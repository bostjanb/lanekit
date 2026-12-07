import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readActivities } from "../src/activity.mjs";
import { SILENT_MS, hostBeats, hostSilentWrites, silentHandle, silentHosts } from "../src/hosts.mjs";
import { parseProfile } from "../src/profile.mjs";
import { git, lkIn, lkOk, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const NOW = new Date("2026-06-15T12:00:00.000Z");
const ago = (min) => new Date(NOW.getTime() - min * 60000).toISOString();

const task = (stem, fm) => ({ stem, file: `items/${stem}.md`, dir: "items", fm: { id: stem, kind: "task", title: `work ${stem}`, state: "open", ...fm }, body: "" });
const beat = (machine, lane, heartbeat) => ({ machine, lane, activity: "idle", since: heartbeat, heartbeat, heartbeatSec: 600 });

function stateOf(records) {
  return { config: { idPrefix: "DEMO" }, counters: {}, records, byId: new Map(records.map((r) => [r.stem, r])), gaps: new Map(), problems: [] };
}

test("a host is silent when its newest heartbeat is older than 30 minutes while it holds claims; this host and a host without a record are not judged", () => {
  const state = stateOf([
    task("DEMO-0001", { state: "claimed", claimed_by: "server:a" }),
    task("DEMO-0002", { state: "claimed", claimed_by: "server:b" }),
    task("DEMO-0003", { state: "claimed", claimed_by: "laptop:a" }),
    task("DEMO-0004", { state: "claimed", claimed_by: "box:a" }),
    task("DEMO-0005", { state: "claimed", claimed_by: "fresh:a" }),
    task("DEMO-0006", { state: "landed", claimed_by: "idle:a" }),
  ]);
  const beats = [beat("server", "a", ago(50)), beat("server", "b", ago(45)), beat("laptop", "a", ago(90)), beat("fresh", "a", ago(40)), beat("fresh", "b", ago(5)), beat("idle", "a", ago(300))];
  assert.equal(SILENT_MS, 30 * 60000);
  assert.deepEqual(silentHosts(state, beats, "laptop", NOW), [
    { host: "server", claims: [{ id: "DEMO-0001", title: "work DEMO-0001" }, { id: "DEMO-0002", title: "work DEMO-0002" }], heartbeat: ago(45) },
  ]);
  assert.deepEqual(silentHosts(state, [beat("server", "a", ago(29))], "laptop", NOW), [], "29 minutes is not silent");
});

test("one item per silence: raised once, not again after the owner answers it, dropped when the host returns, raised anew for a later silence", () => {
  const opts = { owner: "sam", observer: "laptop" };
  const claimed = task("DEMO-0001", { state: "claimed", claimed_by: "server:a" });
  const silent = [{ host: "server", claims: [{ id: "DEMO-0001", title: "work" }], heartbeat: ago(45) }];
  const first = hostSilentWrites(stateOf([claimed]), silent, opts);
  assert.deepEqual(first.raised.map((r) => [r.id, r.host]), [["DEMO-0002", "server"]]);
  assert.equal(first.raised[0].title, `Host server is silent: no heartbeat since 2026-06-15 11:15 UTC while it holds DEMO-0001`);
  const text = first.writes["items/DEMO-0002.md"];
  assert.match(text, /^kind: question$/m);
  assert.match(text, /^handle: host-silent-server$/m);
  assert.match(text, /^waits_on: sam$/m);
  assert.match(text, /^- DEMO-0001 work$/m);
  assert.match(text, new RegExp(`^Last heartbeat: ${ago(45)}$`, "m"));
  const item = { stem: "DEMO-0002", file: "items/DEMO-0002.md", dir: "items", fm: { id: "DEMO-0002", kind: "question", title: "t", handle: silentHandle("server"), state: "open", waits_on: "sam" }, body: `\nLast heartbeat: ${ago(45)}\n` };
  assert.deepEqual(hostSilentWrites(stateOf([claimed, item]), silent, opts), { writes: {}, raised: [], dropped: [] }, "the open item is the one");
  const answered = { ...item, fm: { ...item.fm, state: "answered" } };
  assert.deepEqual(hostSilentWrites(stateOf([claimed, answered]), silent, opts).raised, [], "the owner saw it");
  const back = hostSilentWrites(stateOf([claimed, item]), [], opts);
  assert.deepEqual(back.dropped, ["DEMO-0002"]);
  assert.match(back.writes["items/DEMO-0002.md"], /^state: dropped$/m);
  const again = hostSilentWrites(stateOf([claimed, { ...item, fm: { ...item.fm, state: "dropped" } }]), [{ ...silent[0], heartbeat: ago(35) }], opts);
  assert.deepEqual(again.raised.map((r) => r.id), ["DEMO-0003"]);
});

test("a profile's notify is a command", () => {
  const project = { agent: { tiers: ["fast", "standard", "deep"], models: {}, configured: true }, sets: {} };
  const parse = (json) => parseProfile("config/machines/m.json", json, project);
  assert.equal(parse({ notify: "say hi" }).notify, "say hi");
  assert.equal(Object.hasOwn(parse({}), "notify"), false);
  assert.throws(() => parse({ notify: 3 }), /"notify" must be a command/);
  assert.throws(() => parse({ notify: " " }), /"notify" must be a command/);
});

// The store as another host left it: DEMO-0001 claimed by server:a, whose worker last beat `min` minutes ago.
function otherHost(env, min) {
  const dir = storeDir(env);
  git(dir, "pull", "-q", "--rebase", "origin", "main");
  const file = path.join(dir, "items", "DEMO-0001.md");
  const at = new Date(Date.now() - min * 60000).toISOString();
  if (!/claimed_by/.test(fs.readFileSync(file, "utf8"))) {
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("state: open", `state: claimed\nclaimed_by: server:a\nclaimed_at: ${at}`));
  }
  fs.mkdirSync(path.join(dir, "activity", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "activity", "server", "a.json"), JSON.stringify({ activity: "building DEMO-0001", since: at, heartbeat: at, heartbeatSec: 600 }));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `server beat ${min}`);
  git(dir, "push", "-q", "origin", "HEAD:main");
}

test("the worker raises one owner inbox item for a host silent 30 minutes with claims, runs notify once, and drops the item when the host returns", async () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  lkOk(env, ["new", "task", "--title", "work"]);
  const log = path.join(env.root, "notify.log");
  lkOk(env, ["config", "set", "--machine", "m", "notify", `printf '%s|%s\\n' "$1" "$LANEKIT_NOTIFY_ID" >> ${JSON.stringify(log)}`]);
  const run = () => {
    const r = lkIn(env, env.proj, ["run", "--once"]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const inbox = () => JSON.parse(lkOk(env, ["inbox", "--json"]));
  const notified = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);

  otherHost(env, 20);
  run();
  assert.deepEqual(inbox(), [], "20 minutes is not silent");

  otherHost(env, 45);
  assert.match(run(), /DEMO-0002 Host server is silent: no heartbeat since .* UTC while it holds DEMO-0001/);
  const [item] = inbox();
  assert.equal(item.id, "DEMO-0002");
  assert.equal(item.waits_on, "sam");
  assert.match(item.title, /^Host server is silent: no heartbeat since \d{4}-\d\d-\d\d \d\d:\d\d UTC while it holds DEMO-0001$/);
  await waitFor(() => notified().length === 1, "the notify command");
  assert.deepEqual(notified(), [`${item.title}|DEMO-0002`]);

  run();
  assert.deepEqual(inbox().map((q) => q.id), ["DEMO-0002"], "one item, not one per pass");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(notified().length, 1, "notify runs once");

  otherHost(env, 1);
  run();
  assert.deepEqual(inbox(), [], "the host returned");
  assert.match(lkOk(env, ["show", "DEMO-0002"]), /state: dropped/);
});

test("an item is dropped only when its host holds no claims or has a newer heartbeat, not by the observer's clock; the observer's own item is dropped", () => {
  const opts = { owner: "sam", observer: "laptop" };
  const claimed = task("DEMO-0001", { state: "claimed", claimed_by: "server:a" });
  const item = (host, heartbeat) => ({ stem: "DEMO-0002", file: "items/DEMO-0002.md", dir: "items", fm: { id: "DEMO-0002", kind: "question", title: "t", handle: silentHandle(host), state: "open", waits_on: "sam" }, body: `\nLast heartbeat: ${heartbeat}\n` });
  const writes = (records, beats) => hostSilentWrites(stateOf(records), [], { ...opts, beats: hostBeats(stateOf(records), beats) });
  // Another worker raised the item for the heartbeat 31 minutes ago by its clock; this observer's clock
  // runs behind and sees 25 minutes, so not silent, but the heartbeat is still the newest.
  assert.deepEqual(silentHosts(stateOf([claimed]), [beat("server", "a", ago(25))], "laptop", NOW), []);
  assert.deepEqual(writes([claimed, item("server", ago(25))], [beat("server", "a", ago(25))]), { writes: {}, raised: [], dropped: [] }, "kept");
  assert.deepEqual(writes([claimed, item("server", ago(25))], [beat("server", "a", ago(25)), beat("server", "b", ago(1))]).dropped, ["DEMO-0002"], "a newer heartbeat");
  assert.deepEqual(writes([task("DEMO-0001", { state: "landed", claimed_by: "server:a" }), item("server", ago(45))], [beat("server", "a", ago(45))]).dropped, ["DEMO-0002"], "no claims left");
  const own = task("DEMO-0001", { state: "claimed", claimed_by: "laptop:a" });
  assert.deepEqual(writes([own, item("laptop", ago(45))], [beat("laptop", "a", ago(45))]).dropped, ["DEMO-0002"], "the observer is back");
});

// This machine (m) with lane a, a task claimed by hand there, and a heartbeat record of the lane
// last written `min` minutes ago, as a worker that ticked long ago left it, in phase `activity`.
// With `bare` the task is claimed by the bare machine name m instead of lane a.
function handClaim(min, { activity = "idle", bare = false } = {}) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work"]);
  const started = lkIn(env, lane, ["start", "DEMO-0001", "--tier", "deep"]);
  assert.equal(started.status, 0, started.stderr);
  const age = (m, phase = activity) => {
    const dir = storeDir(env);
    git(dir, "pull", "-q", "--rebase", "origin", "main");
    const at = new Date(Date.now() - m * 60000).toISOString();
    fs.mkdirSync(path.join(dir, "activity", "m"), { recursive: true });
    fs.writeFileSync(path.join(dir, "activity", "m", "a.json"), JSON.stringify({ activity: phase, since: at, heartbeat: at, heartbeatSec: 600 }));
    if (bare) {
      const item = path.join(dir, "items", "DEMO-0001.md");
      fs.writeFileSync(item, fs.readFileSync(item, "utf8").replace(/^claimed_by: m:a$/m, "claimed_by: m"));
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `m beat ${m}`);
    git(dir, "push", "-q", "origin", "main");
  };
  age(min);
  // How another host sees m: the store as m's worker pushed it.
  const seen = () => {
    const dir = storeDir(env);
    git(dir, "pull", "-q", "--rebase", "origin", "main");
    const tasks = fs.readdirSync(path.join(dir, "items")).map((f) => {
      const text = fs.readFileSync(path.join(dir, "items", f), "utf8");
      const fm = Object.fromEntries([...text.matchAll(/^(\w+): (.*)$/gm)].map((m) => [m[1], m[2]]));
      return { stem: f.slice(0, -3), file: `items/${f}`, dir: "items", fm, body: "" };
    });
    return silentHosts(stateOf(tasks), readActivities(dir), "laptop");
  };
  return { env, age, seen };
}

test("a worker that runs no tick keeps the heartbeat of its lanes that hold claims: idle with a claim by hand, or paused, it is not silent", () => {
  const w = handClaim(45);
  assert.equal(w.seen().length, 1, "the record as the old tick left it reads silent");
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.seen(), [], "idle with a claim by hand");
  assert.equal(readActivities(storeDir(w.env)).find((a) => a.machine === "m" && a.lane === "a").activity, "idle", "the phase stays");

  w.age(45);
  lkOk(w.env, ["pause", "--reason", "away"]);
  const p = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(w.seen(), [], "paused");
});

const record = (env) => readActivities(storeDir(env)).find((a) => a.machine === "m" && a.lane === "a");

test("a lane without a tick is kept as idle or paused, never as the working phase a killed tick left; since stays only while the phase is unchanged", () => {
  const w = handClaim(45, { activity: "building DEMO-0001" });
  assert.equal(w.seen().length, 1);
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.seen(), []);
  const kept = record(w.env);
  assert.equal(kept.activity, "idle", "a stale building record is not refreshed as building");
  assert.ok(Date.now() - Date.parse(kept.since) < 5 * 60000, "a new phase starts a new since");

  w.age(45, "idle");
  const before = record(w.env).since;
  lkOk(w.env, ["run", "--once"]);
  assert.equal(record(w.env).activity, "idle");
  assert.equal(record(w.env).since, before, "an unchanged phase keeps its since");

  w.age(45, "building DEMO-0001");
  lkOk(w.env, ["pause", "--reason", "away"]);
  const p = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(w.seen(), []);
  assert.equal(record(w.env).activity, "paused: away", "paused, the lane says so");
});

test("while a task is claimed by the bare machine name, a worker lane with a record keeps its heartbeat though it holds no claim", () => {
  const w = handClaim(45, { bare: true });
  const dir = storeDir(w.env);
  assert.match(fs.readFileSync(path.join(dir, "items", "DEMO-0001.md"), "utf8"), /^claimed_by: m$/m);
  assert.equal(w.seen().length, 1, "the bare claim with an old record reads silent");
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.seen(), [], "the lane's record is refreshed");
  assert.ok(Date.now() - Date.parse(record(w.env).heartbeat) < 5 * 60000);
});
