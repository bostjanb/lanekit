import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readActivities } from "../src/activity.mjs";
import { SILENT_MS, hostBeats, hostSilentWrites, silentHandle, silentHosts } from "../src/hosts.mjs";
import { runFiles } from "../src/journal.mjs";
import { parseProfile } from "../src/profile.mjs";
import { notify, takeBack } from "../src/commands/run.mjs";
import { startOf } from "../src/lock.mjs";
import { runnerIn, workingPhase } from "../src/runner.mjs";
import { git, lkIn, lkOk, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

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

// The store as another host left it: the task `id` claimed by server:a, whose worker last beat `min` minutes ago.
function otherHost(env, min, id = "DEMO-0001") {
  const dir = storeDir(env);
  git(dir, "pull", "-q", "--rebase", "origin", "main");
  const file = path.join(dir, "items", `${id}.md`);
  const at = new Date(Date.now() - min * 60000).toISOString();
  if (!/claimed_by/.test(fs.readFileSync(file, "utf8"))) {
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("state: open", `state: claimed\nclaimed_by: server:a\nclaimed_at: ${at}`));
  }
  fs.mkdirSync(path.join(dir, "activity", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "activity", "server", "a.json"), JSON.stringify({ activity: `building ${id}`, since: at, heartbeat: at, heartbeatSec: 600 }));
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
  lkOk(env, ["config", "set", "--machine", "m", "notify", `printf '%s|%s|%s|%s\\n' "$1" "$LANEKIT_NOTIFY_TITLE" "$LANEKIT_NOTIFY_ID" "$LANEKIT_NOTIFY_HOST" >> ${JSON.stringify(log)}`]);
  const run = () => {
    const r = lkIn(env, env.proj, ["run", "--once"]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /notify/, "a notify command that ends well prints nothing");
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
  assert.deepEqual(notified(), [`${item.title}|${item.title}|DEMO-0002|server`], "the title as $1 and in the environment, the id and the host");
  const beatAt = JSON.parse(fs.readFileSync(path.join(storeDir(env), "activity", "server", "a.json"), "utf8")).heartbeat;
  const shown = lkOk(env, ["show", "DEMO-0002"]);
  assert.match(shown, /The worker on m saw no heartbeat from server for more than 30 minutes while server holds claims\./);
  assert.match(shown, /^- DEMO-0001 work$/m, "the claims the host holds");
  assert.ok(shown.includes(`Last heartbeat: ${beatAt}`), "the heartbeat the silence is counted from");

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

test("a host whose newer heartbeat still reads silent keeps the item it has: none is dropped and none raised until a heartbeat reads fresh", () => {
  const opts = { owner: "sam", observer: "laptop" };
  const claimed = task("DEMO-0001", { state: "claimed", claimed_by: "server:a" });
  const item = (state) => ({ stem: "DEMO-0002", file: "items/DEMO-0002.md", dir: "items", fm: { id: "DEMO-0002", kind: "question", title: "t", handle: silentHandle("server"), state, waits_on: "sam" }, body: `\nLast heartbeat: ${ago(50)}\n` });
  const writes = (records, beats) => {
    const state = stateOf(records);
    const all = hostBeats(state, beats);
    return hostSilentWrites(state, silentHosts(state, [], "laptop", NOW, all), { ...opts, beats: all });
  };
  // The host wrote a newer heartbeat, which reads 40 minutes old here: silent still.
  assert.deepEqual(writes([claimed, item("open")], [beat("server", "a", ago(40))]), { writes: {}, raised: [], dropped: [] }, "the open item stays the one");
  assert.deepEqual(writes([claimed, item("open")], [beat("server", "a", ago(5))]).dropped, ["DEMO-0002"], "a heartbeat that reads fresh");
  assert.deepEqual(writes([claimed, item("answered")], [beat("server", "a", ago(40))]).raised.map((r) => r.id), ["DEMO-0003"], "answered, and silent again by a later heartbeat");
});

// This machine (m) with lane a, a task claimed by hand there, and a heartbeat record of the lane
// last written `min` minutes ago, as a worker that ticked long ago left it, in phase `activity`.
// With `by` the task is claimed by that name instead of m:a: the bare machine name m, or a lane
// of m that is not registered; with `own` it is claimed from the project's own checkout, which
// the worker does not work in. `runner`, `machine` and `run` add to the runner block, the
// machine file and the project's run block.
function handClaim(min, { activity = "idle", by = null, own = false, runner = {}, machine = () => ({}), run = {} } = {}) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, ...run } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0, ...runner }, ...machine(env) });
  const lane = makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work"]);
  if (own) lkOk(env, ["lane", "add", "own", "--own"]);
  const started = lkIn(env, own ? env.proj : lane, ["start", "DEMO-0001", "--tier", "deep"]);
  assert.equal(started.status, 0, started.stderr);
  const age = (m, phase = activity) => {
    const dir = storeDir(env);
    git(dir, "pull", "-q", "--rebase", "origin", "main");
    const at = new Date(Date.now() - m * 60000).toISOString();
    fs.mkdirSync(path.join(dir, "activity", "m"), { recursive: true });
    fs.writeFileSync(path.join(dir, "activity", "m", "a.json"), JSON.stringify({ activity: phase, since: at, heartbeat: at, heartbeatSec: 600 }));
    if (by) {
      const item = path.join(dir, "items", "DEMO-0001.md");
      fs.writeFileSync(item, fs.readFileSync(item, "utf8").replace(/^claimed_by: m:a$/m, `claimed_by: ${by}`));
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

  w.age(45, "precheck DEMO-0001");
  lkOk(w.env, ["run", "--once"]);
  assert.equal(record(w.env).activity, "idle", "a stale precheck record is not refreshed as precheck");

  w.age(45, "building DEMO-0001");
  lkOk(w.env, ["pause", "--reason", "away"]);
  const p = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(w.seen(), []);
  assert.equal(record(w.env).activity, "paused: away", "paused, the lane says so");
});

test("a working phase is one a tick holds only while it works on a task; every other phase is a rest", () => {
  for (const phase of ["building DEMO-0001", "review of DEMO-0001", "gate DEMO-0001", "precheck DEMO-0001"]) assert.equal(workingPhase(phase), true, phase);
  for (const phase of ["idle", "idle: maxTasksPerDay 2 reached", "paused", "paused: away", "paused: limit", "waiting for resources: free disk 1.0 GB is below 5 GB", "building", "gate", ""]) {
    assert.equal(workingPhase(phase), false, phase);
  }
});

const commits = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());

test("a lane resting at waiting for resources makes no store commit on a pass whose heartbeat is not due, one when it is due, and keeps since", () => {
  // Lane a holds DEMO-0001 with a journal, so every pass resumes its tick, and the tick rests
  // at once: the machine never has the free disk the runner asks for.
  const w = handClaim(45, { runner: { minFreeDiskGb: 100000000 } });
  const { env } = w;
  const journal = runFiles(path.join(env.root, "home-a"), "demo", "a").journal;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ id: "DEMO-0001", phase: "implement" }));
  // One pass, with the store commits it made. The phase names the free disk to 0.1 GB: a pass
  // in which that figure moved wrote a new phase for that reason and is measured again.
  const pass = (prepare = () => {}) => {
    for (let i = 0; ; i++) {
      prepare();
      const before = record(env);
      const n = commits(env);
      const r = lkIn(env, env.proj, ["run", "--once"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^demo:a tick: resources/m);
      const after = record(env);
      if (after.activity === before.activity || i === 4) return { before, after, commits: commits(env) - n, log: git(env.remote, "log", "--format=%s", `-${commits(env) - n}`, "main") };
    }
  };
  lkOk(env, ["run", "--once"]);
  assert.match(record(env).activity, /^waiting for resources: free disk /);

  const rest = pass();
  assert.equal(rest.after.activity, rest.before.activity, "the phase the tick wrote stays");
  assert.equal(rest.commits, 0, `a pass whose heartbeat is not due writes nothing:\n${rest.log}`);
  assert.equal(rest.after.since, rest.before.since, "since is kept");
  assert.equal(rest.after.heartbeat, rest.before.heartbeat);

  // The same record with a heartbeat 45 minutes old; since stays, as the status page shows it.
  const due = pass(() => {
    const dir = storeDir(env);
    const file = path.join(dir, "activity", "m", "a.json");
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...old, heartbeat: new Date(Date.now() - 45 * 60000).toISOString() }));
    git(dir, "commit", "-q", "-am", "m beat 45");
    git(dir, "push", "-q", "origin", "main");
  });
  assert.equal(due.after.activity, due.before.activity);
  assert.equal(due.commits, 1, `a due heartbeat is one commit:\n${due.log}`);
  assert.match(due.log.trim(), /^activity\(m:a\): waiting for resources: /, "the tick's own, and the pass adds none after it");
  assert.equal(due.after.since, rest.after.since, "since is kept across the refresh");
  assert.ok(Date.now() - Date.parse(due.after.heartbeat) < 5 * 60000, "the heartbeat is new");
  assert.deepEqual(w.seen(), [], "the resting lane is not silent");
});

test("with the project paused for this host in the portfolio, a lane without a tick reads paused: <reason>", () => {
  // The portfolio assigns demo to m and pauses it there; the machine itself is not paused.
  const portfolio = (env) => {
    const bare = path.join(env.root, "portfolio.git");
    const seed = path.join(env.root, "portfolio-seed");
    git(env.root, "init", "--bare", "-q", "-b", "main", bare);
    git(env.root, "clone", "-q", bare, seed);
    const entry = { name: "demo", repository: path.join(env.root, "project.git"), store: { remote: env.remote, branch: "main" } };
    const hosts = { m: { projects: { demo: { lanes: 1, paused: { reason: "build broken" } } } } };
    fs.writeFileSync(path.join(seed, "portfolio.json"), JSON.stringify({ projects: [entry], hosts }));
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "portfolio");
    git(seed, "push", "-q", "origin", "HEAD:main");
    // The machine's checkout of the portfolio, as an earlier sync left it.
    git(env.root, "clone", "-q", bare, path.join(env.root, "home-a", "portfolio"));
    return { portfolio: { remote: bare, branch: "main", root: path.join(env.root, "ws") } };
  };
  const w = handClaim(45, { activity: "building DEMO-0001", machine: portfolio });
  assert.equal(w.seen().length, 1);
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(record(w.env).activity, "paused: build broken");
  assert.deepEqual(w.seen(), [], "and it is not silent");
});

test("a lane with a journal is not resumed while the machine is paused: its working phase becomes paused: <reason> at once", () => {
  const w = handClaim(2, { activity: "building DEMO-0001" });
  const journal = runFiles(path.join(w.env.root, "home-a"), "demo", "a").journal;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ id: "DEMO-0001", phase: "implement", agent: "another" }));
  lkOk(w.env, ["pause", "--reason", "away"]);
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(record(w.env).activity, "paused: away", "no pass works the journal off while paused");
});

test("while a task is claimed by the bare machine name, a worker lane with a record keeps its heartbeat though it holds no claim", () => {
  const w = handClaim(45, { by: "m" });
  const dir = storeDir(w.env);
  assert.match(fs.readFileSync(path.join(dir, "items", "DEMO-0001.md"), "utf8"), /^claimed_by: m$/m);
  assert.equal(w.seen().length, 1, "the bare claim with an old record reads silent");
  const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.seen(), [], "the lane's record is refreshed");
  assert.ok(Date.now() - Date.parse(record(w.env).heartbeat) < 5 * 60000);
});

test("while a task is claimed from the project's own checkout or by a lane no longer registered, a worker lane with a record keeps its heartbeat", () => {
  for (const [what, opts, by] of [["the own checkout", { own: true }, "m:own"], ["a lane not registered", { by: "m:gone" }, "m:gone"]]) {
    const w = handClaim(45, opts);
    assert.match(fs.readFileSync(path.join(storeDir(w.env), "items", "DEMO-0001.md"), "utf8"), new RegExp(`^claimed_by: ${by}$`, "m"));
    assert.equal(w.seen().length, 1, `${what}: the old record reads silent`);
    const r = lkIn(w.env, w.env.proj, ["run", "--once"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(w.seen(), [], `${what}: the running worker is not silent`);
  }
});

test("a rest phase is kept in a lane without a tick: no store commit while its heartbeat is not due, one that keeps phase and since when it is", () => {
  const phase = "waiting for resources: free disk 1.0 GB is below 5 GB";
  const w = handClaim(2, { activity: phase });
  const { env } = w;
  const pass = () => {
    const before = record(env);
    const n = commits(env);
    const r = lkIn(env, env.proj, ["run", "--once"]);
    assert.equal(r.status, 0, r.stderr);
    return { before, after: record(env), log: git(env.remote, "log", "--format=%s", `-${commits(env) - n}`, "main").trim() };
  };
  const rest = pass();
  assert.equal(rest.log, "", "not due: nothing is written");
  assert.deepEqual(rest.after, rest.before);
  w.age(45);
  const due = pass();
  assert.equal(due.log, "heartbeat(m): 1 lane(s) holding claims");
  assert.equal(due.after.activity, phase, "the phase stays");
  assert.equal(due.after.since, due.before.since, "and its since");
  assert.ok(Date.now() - Date.parse(due.after.heartbeat) < 5 * 60000, "the heartbeat is new");
});

test("a lane whose agent attempt failed is resumed by the next pass: the pass adds no store commit and the record keeps its since", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, attempts: 6 } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work", "--exit", "true"]);
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps: [1, 2, 3].map(() => ({ exit: 2, error: "boom" })) }));
  const pass = () => {
    const n = commits(env);
    const r = lkIn(env, env.proj, ["run", "--once"], "a", { FAKE_SCENARIO: scenario });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^demo:a tick: stopped DEMO-0001 \(agent exited 2: boom\)$/m);
    return git(env.remote, "log", "--format=%s", `-${commits(env) - n}`, "main").trim();
  };
  assert.match(pass(), /^activity\(m:a\): building DEMO-0001$/m, "the first attempt claims and builds");
  const first = record(env);
  assert.equal(first.activity, "building DEMO-0001");
  for (const attempt of [2, 3]) {
    assert.equal(pass(), "", `attempt ${attempt}: no commit`);
    assert.deepEqual(record(env), first, `attempt ${attempt}: the record as the first attempt wrote it`);
  }
});

// A worker over every lane, as a process of its own, with the fake agent's scenario and more environment.
function worker(env, scenario, more = {}) {
  const set = { FAKE_SCENARIO: scenario, ...more };
  const keep = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  try {
    const w = lkSpawn(env, env.proj, ["run"]);
    let stdout = "";
    w.child.stdout.on("data", (d) => (stdout += d));
    const stop = async () => {
      w.child.kill("SIGTERM");
      return w.done;
    };
    return { ...w, stdout: () => stdout, stop };
  } finally {
    for (const [k, v] of Object.entries(keep)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const hanging = (env) => {
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps: [{ hang: true }] }));
  return scenario;
};

test("a lane a runner works in is left to it: neither its own worker nor a second lk run on the machine rewrites its record, also while the machine is paused", async () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, pollSec: 1 } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work", "--exit", "true"]);
  const scenario = hanging(env);
  const w = worker(env, scenario);
  try {
    await waitFor(() => fs.existsSync(`${scenario}.pid`), "the agent");
    const working = record(env);
    assert.equal(working.activity, "building DEMO-0001");
    // Paused, a lane without a runner that still reads building would be rewritten paused: away.
    lkOk(env, ["pause", "--reason", "away"]);
    const n = commits(env);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(commits(env), n, "the worker's own passes write nothing over its running tick");
    assert.deepEqual(record(env), working);
    const second = lkIn(env, env.proj, ["run", "--once"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(commits(env), n, `a second lk run writes nothing over the tick of the first:\n${git(env.remote, "log", "--format=%s", "-2", "main")}`);
    assert.deepEqual(record(env), working);
  } finally {
    await w.stop();
  }
});

test("a lane whose tick ended in an error keeps its record while its journal waits for the next poll", async () => {
  // Lane a holds DEMO-0001 with a journal of another agent, so each of its ticks ends in an
  // error; lane b works, so the worker passes again without waiting for the poll.
  const w = handClaim(2, { activity: "building DEMO-0001", run: { pollSec: 1 } });
  const { env } = w;
  makeLane(env, "b");
  lkOk(env, ["new", "task", "--title", "more", "--exit", "true"]);
  const journal = runFiles(path.join(env.root, "home-a"), "demo", "a").journal;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ id: "DEMO-0001", phase: "implement", agent: "another" }));
  const before = record(env);
  const scenario = hanging(env);
  const run = worker(env, scenario);
  try {
    await waitFor(() => fs.existsSync(`${scenario}.pid`), "the agent in lane b");
    await waitFor(() => (run.stdout().match(/^demo:a tick: error /gm) ?? []).length >= 3, "three ticks of lane a");
    assert.deepEqual(record(env), before, "building DEMO-0001, since unchanged");
    assert.doesNotMatch(git(env.remote, "log", "--format=%s", "main"), /^heartbeat\(m\)/m);
  } finally {
    await run.stop();
  }
});

test("with the remote out of reach a pass raises nothing for a host that reads silent in its checkout, and leaves no commit there", async () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, pollSec: 1 } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work", "--exit", "true"]);
  lkOk(env, ["new", "task", "--title", "other", "--exit", "true"]);
  otherHost(env, 20, "DEMO-0002");
  const scenario = hanging(env);
  const skew = path.join(env.root, "skew");
  fs.writeFileSync(skew, "0");
  // A tick works, so the passes do not sync the store; then the remote goes away, and 15 minutes pass.
  const w = worker(env, scenario, { LANEKIT_CLOCK_SKEW: skew });
  try {
    await waitFor(() => fs.existsSync(`${scenario}.pid`), "the agent");
    fs.renameSync(env.remote, `${env.remote}.off`);
    fs.writeFileSync(skew, String(15 * 60000));
    await waitFor(() => /host check/.test(w.stderr()), "the host check");
    assert.match(w.stderr(), /^lk run: demo: host check skipped, the store did not sync: /m);
    assert.doesNotMatch(w.stderr(), /host check failed/);
    const dir = storeDir(env);
    assert.equal(git(dir, "log", "--format=%s", "origin/main..HEAD").trim(), "", "no unpushed commit");
    assert.deepEqual(fs.readdirSync(path.join(dir, "items")).filter((f) => f.startsWith("DEMO-")).sort(), ["DEMO-0001.md", "DEMO-0002.md"], "no item");
  } finally {
    await w.stop();
    fs.renameSync(`${env.remote}.off`, env.remote);
  }
});

test("a kept heartbeat whose push fails with the remote out of reach leaves an uncommitted edit and an untracked file of the store checkout in place", async () => {
  const w = handClaim(2, { run: { pollSec: 1 } });
  const { env } = w;
  makeLane(env, "b");
  lkOk(env, ["new", "task", "--title", "more", "--exit", "true"]);
  const scenario = hanging(env);
  const run = worker(env, scenario);
  const dir = storeDir(env);
  const edited = path.join(dir, "items", "DEMO-0001.md");
  const draft = path.join(dir, "draft.txt");
  try {
    // Lane b's tick works, so no pass syncs the store; then the remote goes away.
    await waitFor(() => fs.existsSync(`${scenario}.pid`), "the agent in lane b");
    fs.renameSync(env.remote, `${env.remote}.off`);
    const text = `${fs.readFileSync(edited, "utf8")}\nA line by hand.\n`;
    fs.writeFileSync(edited, text);
    fs.writeFileSync(draft, "a draft\n");
    // Lane a's heartbeat comes due.
    const at = new Date(Date.now() - 45 * 60000).toISOString();
    fs.writeFileSync(path.join(dir, "activity", "m", "a.json"), JSON.stringify({ activity: "idle", since: at, heartbeat: at, heartbeatSec: 600 }));
    await waitFor(() => /heartbeat failed/.test(run.stderr()), "the heartbeat write");
    assert.match(run.stderr(), /^lk run: demo: heartbeat failed: /m);
    assert.equal(fs.readFileSync(edited, "utf8"), text, "the edit by hand");
    assert.equal(fs.existsSync(draft) && fs.readFileSync(draft, "utf8"), "a draft\n", "the untracked file");
    assert.ok(Date.parse(record(env).heartbeat) > Date.parse(at), "the heartbeat is written in the checkout");
  } finally {
    await run.stop();
    fs.renameSync(`${env.remote}.off`, env.remote);
  }
});

test("a commit is taken back only when it is the one commit since the write began and holds just the files of that write", () => {
  const dir = path.join(setup().root, "checkout");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  const head = () => git(dir, "rev-parse", "HEAD").trim();
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "the same subject each time");
    return head();
  };
  const first = commit({ a: "1\n" });
  const earlier = commit({ b: "an earlier commit, not pushed\n" });
  assert.equal(takeBack(dir, earlier, ["own"]), null);
  assert.equal(head(), earlier, "a write that made no commit takes none back");
  commit({ own: "1\n" });
  fs.writeFileSync(path.join(dir, "b"), "edited while the push ran\n");
  assert.equal(takeBack(dir, earlier, ["own"]), null);
  assert.equal(head(), earlier, "its own commit is taken back");
  assert.equal(fs.existsSync(path.join(dir, "own")), false);
  assert.equal(fs.readFileSync(path.join(dir, "b"), "utf8"), "edited while the push ran\n", "an edit made meanwhile stays");
  git(dir, "checkout", "-q", "--", "b");
  const swept = commit({ own: "1\n", draft: "by hand\n" });
  assert.match(takeBack(dir, earlier, ["own"]), /^the commit [0-9a-f]{7} stays in the store checkout unpushed: it holds other changes of the checkout$/);
  assert.equal(head(), swept, "a commit that took another file with it stays");
  assert.equal(fs.readFileSync(path.join(dir, "draft"), "utf8"), "by hand\n");
  assert.match(takeBack(dir, first, ["own", "draft"]), /^the commit [0-9a-f]{7} stays in the store checkout unpushed: it is not the only one since the write began$/);
  assert.equal(head(), swept, "nor is a commit taken back with one before it");
  git(dir, "update-ref", "refs/remotes/origin/main", swept);
  assert.equal(takeBack(dir, earlier, ["own"]), null, "a commit the remote has is not one of this write: no line");
  assert.equal(head(), swept);
});

// A store with a silent host, whose remote answers the pass's sync and is gone when the item is
// pushed. With `sweep` the commit also takes a file with it that the write did not write, as
// `git add -A` takes an uncommitted one.
function pushFails(sweep = false) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  lkOk(env, ["new", "task", "--title", "work"]);
  otherHost(env, 45);
  const dir = storeDir(env);
  const hook = path.join(dir, ".git", "hooks", "pre-push");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nmv ${JSON.stringify(env.remote)} ${JSON.stringify(`${env.remote}.off`)}\nexit 1\n`, { mode: 0o755 });
  if (sweep) fs.writeFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho by hand > draft.txt\ngit add draft.txt\n", { mode: 0o755 });
  return { env, dir, hook };
}

test("a host check whose failed commit took another change of the checkout with it leaves the commit there, with one line", () => {
  const { env, dir } = pushFails(true);
  const r = lkIn(env, env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^lk run: demo: the commit [0-9a-f]{7} stays in the store checkout unpushed: it holds other changes of the checkout$/m);
  assert.match(r.stderr, /^lk run: demo: host check failed: /m);
  assert.match(git(dir, "log", "--format=%s", "origin/main..HEAD").trim(), /^host-silent\(m\): DEMO-0002 server silent$/, "the commit stays");
  assert.equal(fs.readFileSync(path.join(dir, "draft.txt"), "utf8"), "by hand\n");
  assert.equal(git(dir, "status", "--porcelain").trim(), "", "and nothing of the checkout is lost or left half");
});

test("a host check whose push fails while the remote goes away takes its commit back; the next pass raises the item", () => {
  const { env, dir, hook } = pushFails();
  const r = lkIn(env, env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^lk run: demo: host check failed: /m);
  assert.doesNotMatch(r.stdout, /is silent/);
  assert.equal(git(dir, "log", "--format=%s", "origin/main..HEAD").trim(), "", "no unpushed commit");
  assert.equal(fs.existsSync(path.join(dir, "items", "DEMO-0002.md")), false, "no item");
  fs.rmSync(hook);
  fs.renameSync(`${env.remote}.off`, env.remote);
  const again = lkIn(env, env.proj, ["run", "--once"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /DEMO-0002 Host server is silent/);
  assert.deepEqual(JSON.parse(lkOk(env, ["inbox", "--json"])).map((q) => q.id), ["DEMO-0002"]);
});

// The host here runs no worker of its own, so nothing drops the item between its heartbeats.
// Clocks that differ by more than the limit are not covered: SPEC 8.10 asks for clocks that agree.
test("while a host without a worker of its own still reads silent, its newer heartbeats keep the open item: one item and one notify over four heartbeats", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  lkOk(env, ["new", "task", "--title", "work"]);
  const log = path.join(env.root, "notify.log");
  lkOk(env, ["config", "set", "--machine", "m", "notify", `printf '%s\\n' "$LANEKIT_NOTIFY_ID" >> ${JSON.stringify(log)}`]);
  const beats = new Set();
  for (const n of [1, 2, 3, 4]) {
    otherHost(env, 40 - n / 100);
    beats.add(JSON.parse(fs.readFileSync(path.join(storeDir(env), "activity", "server", "a.json"), "utf8")).heartbeat);
    const r = lkIn(env, env.proj, ["run", "--once"]);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(beats.size, 4, "four heartbeats");
  assert.deepEqual(JSON.parse(lkOk(env, ["inbox", "--json"])).map((q) => q.id), ["DEMO-0002"]);
  assert.deepEqual(fs.readdirSync(path.join(storeDir(env), "items")).filter((f) => f.startsWith("DEMO-")).sort(), ["DEMO-0001.md", "DEMO-0002.md"], "one item in all");
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["DEMO-0002"], "one notify");
  otherHost(env, 1);
  lkOk(env, ["run", "--once"]);
  assert.deepEqual(JSON.parse(lkOk(env, ["inbox", "--json"])), [], "dropped when a heartbeat reads fresh");
});

test("the watch runs while the worker is paused, and a notify command that fails is one line of the run", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  lkOk(env, ["new", "task", "--title", "work"]);
  lkOk(env, ["config", "set", "--machine", "m", "notify", "echo no such service >&2; exit 3"]);
  lkOk(env, ["pause", "--reason", "away"]);
  otherHost(env, 45);
  const r = lkIn(env, env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DEMO-0002 Host server is silent/);
  assert.match(r.stderr, /^lk run: notify for DEMO-0002 failed: exit 3$/m);
});

test("a failure of the heartbeat write or of the host check is one line each, and the pass goes on", () => {
  const w = handClaim(45);
  const { env } = w;
  lkOk(env, ["new", "task", "--title", "other"]);
  otherHost(env, 45, "DEMO-0002");
  // A record nobody can read: every store write is refused until it is repaired.
  const dir = storeDir(env);
  fs.writeFileSync(path.join(dir, "items", "DEMO-0009.md"), "not a record\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "a broken record");
  git(dir, "push", "-q", "origin", "main");
  const n = commits(env);
  const r = lkIn(env, env.proj, ["run", "--once"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^tick: idle$/m);
  assert.match(r.stderr, /^lk run: demo: heartbeat failed: .*DEMO-0009/m);
  assert.match(r.stderr, /^lk run: demo: host check failed: .*DEMO-0009/m);
  assert.equal(commits(env), n);
});

const item = { id: "DEMO-0002", title: "Host server is silent", host: "server" };

test("notify logs one line for a command that exits nonzero or cannot start, none for one that ends well", async () => {
  const lines = [];
  const log = (l) => lines.push(l);
  notify("exit 3", item, { log });
  await waitFor(() => lines.length === 1, "the line");
  assert.deepEqual(lines, ["lk run: notify for DEMO-0002 failed: exit 3"]);
  notify("true", item, { log, spawnFn: () => { throw new Error("spawn sh ENOENT\nmore"); } });
  assert.deepEqual(lines.slice(1), ["lk run: notify for DEMO-0002 failed: spawn sh ENOENT"]);
  const done = path.join(setup().root, "done");
  notify(`: > ${JSON.stringify(done)}`, item, { log });
  await waitFor(() => fs.existsSync(done), "the command");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(lines.length, 2);
});

test("a notify command still running at its limit is killed with the children of a compound command, and logged", async () => {
  const lines = [];
  const pidFile = path.join(setup().root, "pid");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // sh waits on a child, as in `sleep 30 && true`: a kill of sh alone leaves the child running.
  notify(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait $! && true`, item, { limitMs: 500, log: (l) => lines.push(l) });
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", "the child");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  try {
    assert.equal(alive(pid), true);
    await waitFor(() => lines.length === 1, "the stop");
    assert.deepEqual(lines, ["lk run: notify for DEMO-0002 failed: stopped after 0.5 s"]);
    await waitFor(() => !alive(pid), "the child to end", 3000);
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

test("the probe for a runner only reads the lane's run lock: a lock file it finds stays byte for byte, also an empty one", () => {
  const home = path.join(setup().root, "probe-home");
  const file = path.join(home, "locks", "run-demo-a.lock");
  const probe = () => runnerIn(home, { project: "demo" }, { name: "a" });
  assert.equal(probe(), false, "no lock file");
  assert.equal(fs.existsSync(home), false, "and none made");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const cases = [
    [`${process.pid}\n${JSON.stringify({ start: startOf(process.pid) })}\n`, true, "a holder that runs"],
    [`${process.pid}\n`, true, "a holder that runs and gave no start time"],
    [`${process.pid}\n${JSON.stringify({ start: startOf(process.pid) - 3600 })}\n`, false, "a pid that now belongs to a process started at another time"],
    ["", true, "a file between its creation and its write"],
    ['{"half', true, "a file that names no process"],
    [`${gone}\n`, false, "a holder that is gone"],
  ];
  for (const [body, want, what] of cases) {
    fs.writeFileSync(file, body);
    const ino = fs.statSync(file).ino;
    assert.equal(probe(), want, what);
    assert.equal(fs.readFileSync(file, "utf8"), body, `${what}: the file is as it was`);
    assert.equal(fs.statSync(file).ino, ino, `${what}: the same file`);
  }
  fs.chmodSync(file, 0);
  assert.equal(probe(), true, "a file it may not read");
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`a worker that ${signal} stops kills the notify command that still runs, and ends without waiting for it`, async () => {
    const env = setup();
    projectRepo(env, { run: { models: { default: "m1" }, pollSec: 1 } });
    writeMachine(env, { user: "sam", runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
    lkOk(env, ["new", "task", "--title", "work"]);
    const pidFile = path.join(env.root, "notify.pid");
    lkOk(env, ["config", "set", "--machine", "m", "notify", `sleep 25 & echo $! > ${JSON.stringify(pidFile)}; wait $!`]);
    otherHost(env, 45);
    const w = lkSpawn(env, env.proj, ["run"]);
    let ended = false;
    try {
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", "the notify command");
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      const at = Date.now();
      w.child.kill(signal);
      await w.done;
      ended = true;
      assert.ok(Date.now() - at < 10000, `the worker ended ${Date.now() - at} ms after the signal`);
      assert.match(w.stderr(), /^lk run: notify for DEMO-0002 failed: stopped with the worker$/m);
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, "the end of what the command started", 5000);
    } finally {
      if (!ended) w.child.kill("SIGKILL");
    }
  });
}
