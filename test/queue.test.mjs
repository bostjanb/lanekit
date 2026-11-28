import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, lk, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";
import { fixture } from "./fixtures.mjs";
import { unblocks, workerTasks } from "../src/runner.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const done = { commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };

// A project with a run block and server lanes; the worker is started at the project root.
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
const calls = (w) => (fs.existsSync(`${w.scenario}.calls`) ? fs.readFileSync(`${w.scenario}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const worked = (w) => calls(w).map((c) => /Work item (\S+):/.exec(c.prompt)[1]);
const item = (w, id) => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const state = (w, id) => /^state: (.+)$/m.exec(item(w, id))?.[1];
const worker = (w, ...args) => lkOkIn(w.env, w.env.proj, ["run", ...args]);
const machineJson = (w, change) => {
  const json = JSON.parse(fs.readFileSync(w.env.machine, "utf8"));
  change(json);
  fs.writeFileSync(w.env.machine, JSON.stringify(json));
};

test("unblocks counts the open tasks that wait on a task, through other open tasks too", () => {
  const { state: s } = fixture();
  const open = (id, depends) => ({ stem: id, fm: { kind: "task", state: "open", depends_on: depends } });
  const records = [open("T-1", []), open("T-2", ["T-1"]), open("T-3", ["T-2"]), open("T-4", ["T-1", "T-3"]), { stem: "T-5", fm: { kind: "task", state: "landed", depends_on: ["T-1"] } }];
  const st = { ...s, records };
  assert.equal(unblocks(st, "T-1"), 3);
  assert.equal(unblocks(st, "T-3"), 1);
  assert.equal(unblocks(st, "T-4"), 0);
});

test("until-empty works the queue by priority, the most unblocking task first, parks a failure and goes on", () => {
  const w = world({ run: { attempts: 1 }, steps: [done, { exit: 1, error: "it broke" }, done] });
  const one = task(w, "one");
  const two = task(w, "two");
  const three = task(w, "three", "--depends", two);
  const four = task(w, "four");
  lkOk(w.env, ["set", four, "priority=10"]);
  const out = worker(w, "--until-empty");
  assert.deepEqual(worked(w), [four, two, one]);
  assert.deepEqual([one, two, three, four].map((id) => state(w, id)), ["review", "needs-input", "open", "review"]);
  assert.match(item(w, two), /it broke \(gave up after 1 attempts\)/);
  assert.deepEqual(out.split("\n"), [`demo:s tick: finished ${four}`, `demo:s tick: finished ${two} (needs input)`, `demo:s tick: finished ${one}`, "stopped: nothing is left"]);
  assert.equal(git(w.lanes.s, "status", "--porcelain").trim(), "");
});

test("one pass fills as many lanes as the machine allows, each with its own task", () => {
  const w = world({ lanes: ["s1", "s2", "s3"], machine: { maxActiveLanes: 2 }, steps: [done, done, done] });
  const ids = [task(w, "one"), task(w, "two"), task(w, "three")];
  const out = worker(w, "--once").split("\n").sort();
  assert.deepEqual(out, [`demo:s1 tick: finished ${ids[0]}`, `demo:s2 tick: finished ${ids[1]}`]);
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review", "open"]);
  assert.match(item(w, ids[0]), /lane=s1 /);
  assert.match(item(w, ids[1]), /lane=s2 /);
  assert.equal(worker(w, "--once"), `demo:s1 tick: finished ${ids[2]}`);
  assert.equal(worker(w, "--once"), "tick: idle");
});

test("the worker takes only tasks of active plans and tasks without a plan", () => {
  const w = world({ steps: [done, done] });
  lkOk(w.env, ["new", "plan", "--id", "launch", "--title", "Launch", "--phases", "build"]);
  const planned = task(w, "planned", "--plan", "launch", "--phase", "build");
  assert.match(item(w, "../plans/launch"), /^state: proposed$/m);
  assert.equal(worker(w, "--once"), "tick: idle");
  const free = task(w, "no plan");
  assert.equal(worker(w, "--once"), `demo:s tick: finished ${free}`);
  lkOk(w.env, ["set", "launch", "state=active"]);
  assert.equal(worker(w, "--once"), `demo:s tick: finished ${planned}`);
});

test("a turn limit with work in the tree resumes the session once; a second one, or a clean tree, parks", () => {
  const limit = { subtype: "error_max_turns" };
  const w = world({ steps: [{ ...limit, dirty: "half.txt" }, done, { ...limit, dirty: "half.txt" }, { ...limit, dirty: "more.txt" }, limit] });
  const [one, two, three] = [task(w, "one"), task(w, "two"), task(w, "three")];
  worker(w, "--until-empty");
  const c = calls(w);
  assert.deepEqual(c.map((x) => (x.argv.includes("--resume") ? "resume" : "start")), ["start", "resume", "start", "resume", "start"]);
  assert.match(c[1].prompt, /^Note: you stopped at the turn limit/);
  assert.deepEqual([one, two, three].map((id) => state(w, id)), ["review", "needs-input", "needs-input"]);
  assert.equal(git(w.origin, "show", `refs/heads/review/${one}:half.txt`), "scratch\n");
  assert.match(item(w, two), /stopped at the turn limit again after one resume\n\nWork is parked at refs\/wip\/m\/s\//);
  assert.match(item(w, three), /stopped at the turn limit with a clean tree/);
});

test("a dev lane is worked only when no session is in it: no claim, a clean tree, nothing unpushed", () => {
  const w = world({ lanes: [], steps: [done] });
  const d1 = makeLane(w.env, "d1");
  const d2 = makeLane(w.env, "d2");
  const held = lkOk(w.env, ["new", "task", "--title", "a session's"]);
  lkOkIn(w.env, d1, ["start", held]);
  fs.writeFileSync(path.join(d2, "scratch.txt"), "mine\n");
  const next = lkOk(w.env, ["new", "task", "--title", "for the worker"]);
  assert.equal(worker(w, "--once"), "tick: idle");
  assert.equal(lkOkIn(w.env, d1, ["run", "--once"]), `tick: busy (${held} is claimed there without a journal of the worker)`);
  assert.equal(lkOkIn(w.env, d2, ["run", "--once"]), "tick: busy (the working tree is dirty)");
  assert.equal(fs.readFileSync(path.join(d2, "scratch.txt"), "utf8"), "mine\n");
  fs.rmSync(path.join(d2, "scratch.txt"));
  assert.equal(worker(w, "--once"), `demo:d2 tick: finished ${next}`);
  assert.equal(state(w, held), "claimed");
});

test("the worker leaves the project's own checkout alone", () => {
  const w = world({ lanes: [], steps: [done] });
  lkOk(w.env, ["lane", "add", "own", "--own"]);
  task(w, "one");
  assert.equal(worker(w, "--once"), "tick: idle");
  const r = lk(w.env, ["run", "--once", "--lane", "own"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /own checkout; the worker does not work in it/);
});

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

test("one worker serves every registered project, the first priority first, within the machine's slots", () => {
  const w = world({ machine: { maxActiveLanes: 1 }, steps: [done, done] });
  const other = secondProject(w);
  machineJson(w, (json) => {
    json.projects = [{ name: "demo", path: w.env.proj, priority: 5 }, { name: "other", path: other, priority: 1 }];
  });
  const mine = task(w, "demo work");
  const theirs = lkOkIn(w.env, other, ["new", "task", "--title", "urgent", "--lane", "server"]);
  assert.equal(worker(w, "--once"), `other:s tick: finished ${theirs}`);
  assert.equal(state(w, mine), "open");
  assert.equal(worker(w, "--once"), `demo:s tick: finished ${mine}`);
  lkOkIn(w.env, other, ["pause", "--reason", "holiday"]);
  lkOkIn(w.env, other, ["new", "task", "--title", "later", "--lane", "server"]);
  assert.equal(worker(w, "--until-empty"), "stopped: nothing is left");
  lkOk(w.env, ["pause", "--reason", "holiday"]);
  assert.equal(worker(w, "--until-empty"), "stopped: paused");
});

test("with run.reconcile each tick lands the review tasks that git shows as merged", () => {
  const w = world({ run: { reconcile: true }, steps: [done] });
  const one = task(w, "one");
  worker(w, "--once");
  assert.equal(state(w, one), "review");
  git(w.lanes.s, "push", "-q", "origin", `origin/review/${one}:refs/heads/main`);
  assert.equal(worker(w, "--once"), "tick: idle");
  assert.equal(state(w, one), "review");
  task(w, "two");
  lkOk(w.env, ["set", "DEMO-0002", "waits_on=owner"]);
  lkOkIn(w.env, w.lanes.s, ["run", "--once"]);
  assert.equal(state(w, one), "landed");
  assert.match(item(w, one), /reconcile landed commits=/);
});

test("the worker polls the stores and starts when a task appears; a signal stops it", async () => {
  const w = world({ run: { pollSec: 1 }, steps: [done] });
  const spawned = lkSpawn(w.env, w.env.proj, ["run"]);
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const one = lkOk(w.env, ["new", "task", "--title", "late", "--lane", "server"], "b");
    await waitFor(() => fs.existsSync(path.join(storeDir(w.env), "items", `${one}.md`)) && state(w, one) === "review", "the late task to reach review", 90000);
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0);
  assert.match(r.stdout, /demo:s tick: finished DEMO-0001\nstopped; the journal is kept/);
});

test("lk run needs a run block somewhere, and rejects arguments", () => {
  const plain = setup();
  projectRepo(plain);
  const p = lk(plain, ["run", "--once"]);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /needs a project with a "run" block/);
  assert.equal(lkIn(plain, plain.proj, ["run", "now"]).status, 1);
  assert.equal(workerTasks.length, 3);
});
