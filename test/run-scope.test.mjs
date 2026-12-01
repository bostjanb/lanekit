import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, lk, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";
import { makeScope, parseDuration, parseUntil } from "../src/run-scope.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const done = { commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };

function world({ lanes = ["s"], run = {}, machine = {}, steps = [] } = {}) {
  const env = setup();
  const origin = projectRepo(env, { run: { models: { default: "m1" }, ...run } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 }, ...machine });
  const dirs = Object.fromEntries(lanes.map((name) => [name, makeLane(env, name, ["--kind", "server"])]));
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps }));
  process.env.FAKE_SCENARIO = scenario;
  return { env, origin, lanes: dirs, scenario };
}

const task = (w, title, ...args) => lkOk(w.env, ["new", "task", "--title", title, "--lane", "server", ...args]);
const item = (w, id) => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const state = (w, id) => /^state: (.+)$/m.exec(item(w, id))[1];
const worker = (w, ...args) => lkOkIn(w.env, w.env.proj, ["run", ...args]);
const calls = (w) => (fs.existsSync(`${w.scenario}.calls`) ? fs.readFileSync(`${w.scenario}.calls`, "utf8").trim().split("\n").length : 0);
const plan = (w, id) => {
  lkOk(w.env, ["new", "plan", "--id", id, "--title", id, "--phases", "build"]);
  lkOk(w.env, ["set", id, "state=active"]);
};

function secondProject(w) {
  const root = w.env.root;
  const proj = path.join(root, "other");
  fs.mkdirSync(proj);
  const [remote, origin] = [path.join(root, "other-store.git"), path.join(root, "other.git")];
  for (const bare of [remote, origin]) git(root, "init", "--bare", "-q", "-b", "main", bare);
  fs.writeFileSync(path.join(proj, "lanekit.json"), JSON.stringify({ project: "other", idPrefix: "OTH", store: { remote, branch: "main" }, integrationBranch: "main", run: { models: { default: "m1" } } }));
  git(proj, "init", "-q", "-b", "main");
  git(proj, "add", "-A");
  git(proj, "commit", "-q", "-m", "init");
  git(proj, "remote", "add", "origin", origin);
  git(proj, "push", "-q", "origin", "main");
  lkOkIn(w.env, proj, ["store", "init"]);
  lkOkIn(w.env, proj, ["lane", "create", "s", "--kind", "server"]);
  return proj;
}

test("a duration and a time of day parse, anything else is a usage error", () => {
  assert.equal(parseDuration("90s"), 90);
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("2d"), 172800);
  for (const bad of ["", "90", "m", "0s", "1x", "1h 30m"]) assert.throws(() => parseDuration(bad), /duration/, bad);
  const now = new Date(2026, 10, 28, 12, 0).getTime();
  assert.equal(parseUntil("18:30", now), new Date(2026, 10, 28, 18, 30).getTime());
  assert.equal(parseUntil("06:00", now), new Date(2026, 10, 29, 6, 0).getTime());
  assert.equal(parseUntil("2026-11-30T06:00", now), new Date(2026, 10, 30, 6, 0).getTime());
  for (const bad of ["25:00", "12:75", "tomorrow", "2026-11-27T06:00"]) assert.throws(() => parseUntil(bad, now), /--until/, bad);
});

test("a scope counts tasks, ends at its deadline and refuses a bad option", () => {
  let clock = 1000;
  const scope = makeScope({ tasks: "2", for: "10s", plan: ["a,b", "a"], project: ["x"] }, () => clock);
  assert.deepEqual([...scope.plans], ["a", "b"]);
  assert.deepEqual(scope.projects, ["x"]);
  assert.equal(scope.full(), false);
  scope.taken = 2;
  assert.equal(scope.full(), true);
  assert.equal(scope.ending(), true);
  assert.equal(scope.why(), "2 task(s) taken (--tasks 2)");
  scope.taken = 0;
  assert.equal(scope.wait(120), 10);
  clock += 11000;
  assert.equal(scope.expired(), true);
  assert.equal(scope.wait(120), 120);
  assert.equal(scope.why(), "time is up");
  for (const values of [{ tasks: "0" }, { tasks: "x" }, { tasks: "1.5" }, { for: "1h", until: "18:00" }]) assert.throws(() => makeScope(values), /--tasks|exclude/);
});

test("--project and --plan narrow what the worker takes, and a name that is nowhere is refused", () => {
  const w = world({ steps: [done, done, done] });
  const other = secondProject(w);
  const json = JSON.parse(fs.readFileSync(w.env.machine, "utf8"));
  json.projects = [{ name: "demo", path: w.env.proj, priority: 5 }, { name: "other", path: other, priority: 1 }];
  fs.writeFileSync(w.env.machine, JSON.stringify(json));
  plan(w, "one");
  plan(w, "two");
  const inOne = task(w, "in one", "--plan", "one", "--phase", "build");
  const inTwo = task(w, "in two", "--plan", "two", "--phase", "build");
  const free = task(w, "no plan");
  const theirs = lkOkIn(w.env, other, ["new", "task", "--title", "theirs", "--lane", "server"]);

  const bad = lk(w.env, ["run", "--once", "--project", "nope"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--project nope: not served here; known: other, demo/);
  const noPlan = lk(w.env, ["run", "--once", "--plan", "three"]);
  assert.equal(noPlan.status, 1);
  assert.match(noPlan.stderr, /--plan three: no such plan/);

  assert.equal(worker(w, "--once", "--project", "demo", "--plan", "two"), `demo:s tick: finished ${inTwo}`);
  assert.deepEqual([inOne, inTwo, free].map((id) => state(w, id)), ["open", "review", "open"]);
  assert.equal(lkOkIn(w.env, other, ["show", theirs, "--json"]).includes('"state": "open"'), true);
  assert.equal(worker(w, "--once", "--project", "demo", "--plan", "two"), "tick: idle");
  assert.equal(worker(w, "--once", "--project", "demo"), `demo:s tick: finished ${inOne}`);
  assert.equal(worker(w, "--until-empty", "--project", "other"), `other:s tick: finished ${theirs}\nstopped: nothing is left`);
  assert.equal(state(w, free), "open");
});

test("--plan of a registered project that is not served names that project and what it lacks", () => {
  const w = world();
  const other = secondProject(w);
  plan(w, "mine");
  lkOkIn(w.env, other, ["new", "plan", "--id", "theirs", "--title", "theirs", "--phases", "build"]);
  const file = path.join(other, "lanekit.json");
  const full = JSON.parse(fs.readFileSync(file, "utf8"));
  const without = (...keys) => {
    const config = { ...full };
    for (const k of keys) delete config[k];
    fs.writeFileSync(file, JSON.stringify(config));
  };
  without("run");
  const json = JSON.parse(fs.readFileSync(w.env.machine, "utf8"));
  json.projects = [{ name: "demo", path: w.env.proj, priority: 5 }, { name: "other", path: other, priority: 1 }];
  fs.writeFileSync(w.env.machine, JSON.stringify(json));

  const unserved = lk(w.env, ["run", "--once", "--plan", "theirs"]);
  assert.equal(unserved.status, 1);
  assert.match(unserved.stderr, /--plan theirs: theirs is a plan of other, which is not served: it has no run block/);
  const typo = lk(w.env, ["run", "--once", "--plan", "three"]);
  assert.match(typo.stderr, /--plan three: no such plan; known: mine/);
  const both = lk(w.env, ["run", "--once", "--plan", "theirs,typo"]);
  assert.equal(both.status, 1);
  assert.match(both.stderr, /--plan theirs, typo: theirs is a plan of other, which is not served: it has no run block; typo: no such plan; known: mine/);

  // No branch in the file, and none for lk to find from origin/HEAD.
  without("integrationBranch");
  const lanes = JSON.parse(fs.readFileSync(w.env.machine, "utf8")).lanes ?? [];
  for (const dir of [other, ...lanes.filter((l) => l.project === "other").map((l) => l.path)]) git(dir, "remote", "set-head", "origin", "-d");
  const noBranch = lk(w.env, ["run", "--once", "--plan", "theirs"]);
  assert.equal(noBranch.status, 1);
  assert.match(noBranch.stderr, /which is not served: it has no land branch$/m);
  without("run", "integrationBranch");
  const neither = lk(w.env, ["run", "--once", "--plan", "theirs"]);
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /which is not served: it has no run block and no land branch$/m);
});

test("--tasks stops the worker after that many tasks, and the tasks of a plan are not exceeded", () => {
  const w = world({ steps: [done, done, done, done] });
  const ids = ["one", "two", "three"].map((t) => task(w, t));
  const out = worker(w, "--tasks", "2");
  assert.deepEqual(out.split("\n"), [`demo:s tick: finished ${ids[0]}`, `demo:s tick: finished ${ids[1]}`, "stopped: 2 task(s) taken (--tasks 2)"]);
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review", "open"]);
  const json = worker(w, "--tasks", "1", "--json");
  assert.equal(JSON.parse(json.slice(json.indexOf("{"))).status, "limit");
  assert.equal(state(w, ids[2]), "review");
});

test("--for and --until end an idle worker at their time, and a time in the past is refused", () => {
  const w = world();
  const started = Date.now();
  assert.equal(worker(w, "--for", "1s"), "stopped: time is up");
  assert.ok(Date.now() - started < 60000);
  const past = lk(w.env, ["run", "--until", "2020-01-01T00:00"]);
  assert.equal(past.status, 1);
  assert.match(past.stderr, /already past/);
  assert.equal(lk(w.env, ["run", "--for", "soon"]).status, 1);
  assert.equal(lk(w.env, ["run", "--tasks", "0"]).status, 1);
});

test("the worker works in the owner's own checkout only when it is registered with worker, and then only when it is free", () => {
  const w = world({ lanes: [], steps: [done] });
  assert.match(lk(w.env, ["lane", "add", "own", "--worker"]).stderr, /--worker is for the project's own checkout/);
  lkOk(w.env, ["lane", "add", "own", "--own", "--worker"]);
  assert.match(fs.readFileSync(w.env.machine, "utf8"), /"worker": true/);
  const one = lkOk(w.env, ["new", "task", "--title", "for the worker"]);
  const own = w.env.proj;
  fs.writeFileSync(path.join(own, "scratch.txt"), "mine\n");
  assert.equal(worker(w, "--once"), "tick: busy (the working tree is dirty)");
  assert.equal(fs.readFileSync(path.join(own, "scratch.txt"), "utf8"), "mine\n");
  assert.equal(state(w, one), "open");
  fs.rmSync(path.join(own, "scratch.txt"));
  assert.equal(worker(w, "--once"), `tick: finished ${one}`);
  assert.equal(state(w, one), "review");
  assert.equal(git(own, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.equal(git(own, "status", "--porcelain").trim(), "");
  assert.equal(fs.existsSync(path.join(own, "a.txt")), false);
  assert.equal(git(w.origin, "show", `refs/heads/review/${one}:a.txt`), "x\n");
});

test("an own checkout that is not registered with worker stays refused, in a pass and with --lane", () => {
  const w = world({ lanes: [], steps: [done] });
  lkOk(w.env, ["lane", "add", "own", "--own"]);
  lkOk(w.env, ["new", "task", "--title", "one"]);
  assert.equal(worker(w, "--once"), "tick: idle");
  const r = lk(w.env, ["run", "--once", "--lane", "own"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /own checkout; the worker does not work in it/);
  assert.equal(calls(w), 0);
});

test("Ctrl-C once lets the running task end and takes no other; Ctrl-C twice parks it with its patch", async () => {
  const w = world({ steps: [{ ...done, delayMs: 1500 }, { commit: [{ file: "b.txt" }], dirty: "half.txt", hang: true }, done] });
  const [one, two, three] = [task(w, "one"), task(w, "two"), task(w, "three")];
  const first = lkSpawn(w.env, w.env.proj, ["run"]);
  await waitFor(() => calls(w) === 1, "the first agent");
  first.child.kill("SIGINT");
  const r1 = await first.done;
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, new RegExp(`demo:s tick: finished ${one}\nstopped: interrupted; the running tasks ended`));
  assert.match(r1.stderr, /Ctrl-C again parks them/);
  assert.deepEqual([one, two, three].map((id) => state(w, id)), ["review", "open", "open"]);
  assert.equal(calls(w), 1);

  const second = lkSpawn(w.env, w.env.proj, ["run"]);
  await waitFor(() => fs.existsSync(`${w.scenario}.pid`), "the agent to hang");
  second.child.kill("SIGINT");
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(second.child.exitCode, null);
  assert.equal(state(w, two), "claimed");
  second.child.kill("SIGINT");
  const r2 = await second.done;
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, new RegExp(`demo:s tick: parked ${two} \\(work at refs/wip/m/s/${two}\\)`));
  assert.equal(state(w, two), "open");
  assert.match(item(w, two), /## Parked\n\nStopped by the owner; the work is at refs\/wip\/m\/s\/DEMO-0002\.\n\nPatch: \S+s\.DEMO-0002\.patch\n\nParked by m:s at /);
  assert.equal(git(w.origin, "show", `refs/wip/m/s/${two}:half.txt`), "scratch\n");
  const patch = /Patch: (\S+)/.exec(item(w, two))[1];
  assert.match(fs.readFileSync(patch, "utf8"), /b\.txt[\s\S]*half\.txt/);
  assert.equal(git(w.lanes.s, "status", "--porcelain").trim(), "");
  assert.equal(git(w.lanes.s, "rev-list", "--count", "origin/main..HEAD").trim(), "0");
  assert.equal(state(w, three), "open");
  assert.equal(fs.existsSync(path.join(w.env.root, "home-a", "runs", "demo", "s.json")), false);
  assert.equal(lkIn(w.env, w.env.proj, ["status"]).status, 0);
});
