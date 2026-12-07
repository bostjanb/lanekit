import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SILENT_MS, hostSilentWrites, silentHandle, silentHosts } from "../src/hosts.mjs";
import { parseProfile } from "../src/profile.mjs";
import { git, lkIn, lkOk, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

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
