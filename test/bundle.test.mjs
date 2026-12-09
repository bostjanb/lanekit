import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundleOrder, readyTasks } from "../src/bundle.mjs";
import { commitIn, git, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");

// A project whose gate is red while red.txt exists, a dev lane `a` to bundle in, and a
// plain clone `work` where the tests build review branches.
function world({ config = {}, work = "main", machine = {} } = {}) {
  const env = setup();
  const origin = projectRepo(env, { gate: ["test ! -f red.txt"], ...config });
  if (work !== "main") git(env.proj, "push", "-q", "origin", `main:refs/heads/${work}`);
  writeMachine(env, machine);
  const lane = makeLane(env, "a");
  const clone = path.join(env.root, "work");
  git(env.root, "clone", "-q", origin, clone);
  return { env, origin, lane, clone, work };
}

// A task in review whose branch adds `file` on top of `from`.
function review(w, file, { text = "x\n", from = `origin/${w.work}`, args = [] } = {}) {
  const id = lkOk(w.env, ["new", "task", "--title", `add ${file}`, ...args]);
  git(w.clone, "fetch", "-q", "origin");
  git(w.clone, "checkout", "-q", "-B", "t", from);
  fs.mkdirSync(path.dirname(path.join(w.clone, file)), { recursive: true });
  commitIn(w.clone, file, text);
  git(w.clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOk(w.env, ["set", id, "state=review"]);
  return id;
}

// A commit straight on a branch of the origin.
function pushTo(w, branch, file, text) {
  git(w.clone, "fetch", "-q", "origin");
  git(w.clone, "checkout", "-q", "-B", "t", `origin/${branch}`);
  fs.mkdirSync(path.dirname(path.join(w.clone, file)), { recursive: true });
  commitIn(w.clone, file, text);
  git(w.clone, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}

const item = (w, id) => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const state = (w, id) => /^state: (.+)$/m.exec(item(w, id))[1];
const tip = (w, ref) => git(w.origin, "rev-parse", ref).trim();
const has = (w, ref) => git(w.origin, "for-each-ref", ref).trim() !== "";
const files = (w, ref) => git(w.origin, "ls-tree", "-r", "--name-only", ref).trim().split("\n");
const bundle = (w, ...args) => lkIn(w.env, w.lane, ["bundle", ...args]);

test("a clean bundle lands every ready task under one bundle commit, and a second run does nothing", () => {
  const w = world();
  lkOk(w.env, ["new", "plan", "--id", "launch", "--title", "Launch", "--phases", "build,ship"]);
  const late = review(w, "late.txt", { args: ["--plan", "launch", "--phase", "ship"] });
  const early = review(w, "early.txt", { args: ["--plan", "launch", "--phase", "build"] });
  const free = review(w, "free.txt");
  const before = tip(w, "main");
  assert.equal(lkOkIn(w.env, w.lane, ["bundle", "--dry-run"]), `would bundle into main, in this order: ${free}, ${early}, ${late}`);
  assert.equal(tip(w, "main"), before);

  const out = lkOkIn(w.env, w.lane, ["bundle"]);
  const commit = tip(w, "main");
  assert.equal(out, `bundle ${commit.slice(0, 7)} on main: 3 task(s) landed (${free}, ${early}, ${late}) after 1 gate run(s)`);
  assert.equal(tip(w, "main^1"), before);
  assert.equal(git(w.origin, "log", "-1", "--format=%s", "main").trim(), `bundle: ${free}, ${early}, ${late}`);
  assert.deepEqual(git(w.origin, "log", "--merges", "--format=%s", `${before}..main^2`).trim().split("\n"), [`merge ${late}: add late.txt`, `merge ${early}: add early.txt`, `merge ${free}: add free.txt`]);
  for (const id of [late, early, free]) {
    assert.equal(state(w, id), "landed");
    assert.match(item(w, id), new RegExp(`landed commits=${before}\\.\\.${commit} — bundle ${commit.slice(0, 7)} of 3 task\\(s\\)`));
    assert.equal(has(w, `refs/heads/review/${id}`), false);
  }
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), commit);
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");

  assert.equal(lkOkIn(w.env, w.lane, ["bundle"]), "nothing bundled");
  assert.equal(tip(w, "main"), commit);
});

test("a commit-msg hook of the repository does not stop the bundle's merges", () => {
  const w = world();
  const hook = path.join(w.lane, ".git", "hooks", "commit-msg");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho 'commitlint: type must be one of [feat, fix]' >&2\nexit 1\n", { mode: 0o755 });
  const one = review(w, "one.txt");
  const two = review(w, "two.txt");
  const before = tip(w, "main");
  lkOkIn(w.env, w.lane, ["bundle"]);
  assert.notEqual(tip(w, "main"), before);
  for (const id of [one, two]) assert.equal(state(w, id), "landed");
});

test("a task whose merge conflicts goes back to open, its dependent leaves the bundle, the rest lands", () => {
  const w = world();
  const first = review(w, "f.txt", { text: "from the task\n" });
  const second = review(w, "g.txt", { from: `origin/review/${first}`, args: ["--depends", first] });
  const other = review(w, "h.txt");
  const kept = tip(w, `review/${first}`);
  pushTo(w, "main", "f.txt", "from main\n");

  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.match(out[0], new RegExp(`^bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${other}\\) after 1 gate run\\(s\\)$`));
  assert.equal(out[1], `sent back ${first}: merging review/${first} into main conflicts in f.txt: rebase onto origin/main`);
  assert.equal(out[2], `left in review ${second}: needs ${first}, which left the bundle`);
  assert.deepEqual([first, second, other].map((id) => state(w, id)), ["open", "review", "landed"]);
  assert.match(item(w, first), /## Rejected\n\nmerging review\/DEMO-0001 into main conflicts in f\.txt/);
  assert.equal(tip(w, `refs/wip/rejected/${first}`), kept);
  assert.equal(has(w, `refs/heads/review/${first}`), false);
  assert.equal(has(w, `refs/heads/review/${second}`), true);
  assert.deepEqual(files(w, "main").sort(), ["f.txt", "h.txt", "lanekit.json"]);

  const again = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.deepEqual(again, ["nothing bundled", `left in review ${second}: needs ${first}, which is open and not in the bundle`]);
});

test("a red bundle is split in order: the green part lands, the task that is red alone goes back", () => {
  const w = world();
  const one = review(w, "one.txt");
  const bad = review(w, "red.txt");
  const three = review(w, "three.txt");
  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.match(out[0], new RegExp(`: 2 task\\(s\\) landed \\(${one}, ${three}\\) after 4 gate run\\(s\\)$`));
  assert.equal(out[1], `sent back ${bad}: the gate failed with ${bad} merged into main after ${one}; command failed: test ! -f red.txt`);
  assert.deepEqual([one, bad, three].map((id) => state(w, id)), ["landed", "open", "landed"]);
  assert.deepEqual(files(w, "main").sort(), ["lanekit.json", "one.txt", "three.txt"]);
  assert.equal(git(w.origin, "rev-list", "--count", "--first-parent", "main").trim(), "2");
});

test("a bundle logs its merges, each gate's start, end and red step, and each split, and lk status shows the gate that runs", () => {
  // Each gate run keeps what the bundle's record and lk status said while it ran.
  const gate = ['cat "$LANEKIT_HOME/runs/demo/a.bundle.json" >> "$LANEKIT_HOME/seen.txt"', `"${process.execPath}" "${BIN}" status >> "$LANEKIT_HOME/status.txt"`, "test ! -f red.txt"];
  const w = world({ config: { gate } });
  const [one, bad, three] = [review(w, "one.txt"), review(w, "red.txt"), review(w, "three.txt")];
  const home = path.join(w.env.root, "home-a");
  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.match(out[0], new RegExp(`landed \\(${one}, ${three}\\) after 4 gate run\\(s\\)$`));
  const commit = tip(w, "main").slice(0, 7);

  const log = fs.readFileSync(path.join(home, "runs", "demo", "a.log"), "utf8").trim().split("\n");
  for (const line of log) assert.match(line, /^\d{4}-\d\d-\d\dT\S+ bundle /);
  const lines = log.map((l) => l.replace(/^\S+ bundle /, "").replace(/ in \d+s/, " in Ns"));
  assert.match(lines[0], new RegExp(`^start on main [0-9a-f]{7}: ${one}, ${bad}, ${three}$`));
  assert.deepEqual(
    lines.slice(1).map((l) => l.replace(/ \([0-9a-f]{7}\)$/, "")),
    [
      `merged ${one}`,
      `merged ${bad}`,
      `merged ${three}`,
      `gate 1/4 start: ${one}, ${bad}, ${three}`,
      "gate 1/4 red in Ns: command failed: test ! -f red.txt",
      `split ${one}, ${bad}, ${three}: ${one}, ${bad} first, then ${three}`,
      `merged ${one}`,
      `merged ${bad}`,
      `gate 2/4 start: ${one}, ${bad}`,
      "gate 2/4 red in Ns: command failed: test ! -f red.txt",
      `split ${one}, ${bad}: ${one} first, then ${bad}`,
      `merged ${one}`,
      `gate 3/4 start: ${one}`,
      "gate 3/4 green in Ns",
      `merged ${bad}`,
      `not gated again, red before: ${one}, ${bad}`,
      `sent back ${bad}: the gate failed with ${bad} merged into main after ${one}; command failed: test ! -f red.txt`,
      `merged ${three}`,
      `gate 4/4 start: ${three}`,
      "gate 4/4 green in Ns",
      `pushed ${commit} to main: ${one}, ${three} after 4 gate run(s)`,
    ],
  );

  const seen = fs.readFileSync(path.join(home, "seen.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(seen.map((s) => s.activity), [`bundle gate 1/4: ${one}, ${bad}, ${three}`, `bundle gate 2/4: ${one}, ${bad}`, `bundle gate 3/4: ${one}`, `bundle gate 4/4: ${three}`]);
  assert.deepEqual(seen[3].ids, [three]);
  const status = fs.readFileSync(path.join(home, "status.txt"), "utf8");
  assert.match(status, new RegExp(`run a: bundle gate 2/4: ${one}, ${bad}`));
  assert.equal(fs.existsSync(path.join(home, "runs", "demo", "a.bundle.json")), false);
  assert.doesNotMatch(lkOkIn(w.env, w.lane, ["status"]), /run a: bundle/);
});

test("lk status does not read a bundle record whose process is gone", () => {
  const w = world();
  const file = path.join(w.env.root, "home-a", "runs", "demo", "a.bundle.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = (pid) => fs.writeFileSync(file, `${JSON.stringify({ pid, activity: "bundle gate 1/4: DEMO-0001", ids: ["DEMO-0001"], since: new Date().toISOString() })}\n`);
  record(process.pid);
  assert.match(lkOkIn(w.env, w.lane, ["status"]), /run a: bundle gate 1\/4: DEMO-0001/);
  const gone = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(gone.status, 0);
  record(gone.pid);
  assert.doesNotMatch(lkOkIn(w.env, w.lane, ["status"]), /run a: bundle/);
});

test("at bundle.maxGates the rest stays in review, and a gate that is red without any task sends nothing back", () => {
  // The lines the bundle logged, without the time, the commits and the seconds.
  const logged = (x) =>
    fs.readFileSync(path.join(x.env.root, "home-a", "runs", "demo", "a.log"), "utf8").trim().split("\n")
      .map((l) => l.replace(/^\S+ bundle /, "").replace(/ in \d+s/, " in Ns").replace(/ \([0-9a-f]{7}\)$/, ""));
  const w = world({ config: { bundle: { maxGates: 2 } } });
  const ids = [review(w, "one.txt"), review(w, "red.txt"), review(w, "three.txt")];
  const before = tip(w, "main");
  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.equal(out[0], "nothing bundled after 2 gate run(s)");
  assert.equal(out[1], `left in review ${ids[0]}: the bundle used its 2 gate run(s) (bundle.maxGates); run lk bundle again`);
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review", "review"]);
  assert.equal(tip(w, "main"), before);
  const spent = "the bundle used its 2 gate run(s) (bundle.maxGates); run lk bundle again";
  assert.deepEqual(logged(w).slice(-7), [
    `merged ${ids[0]}`,
    `left ${ids[0]} in review: ${spent}`,
    `merged ${ids[1]}`,
    `left ${ids[1]} in review: ${spent}`,
    `merged ${ids[2]}`,
    `left ${ids[2]} in review: ${spent}`,
    "nothing landed after 2 gate run(s)",
  ]);

  // The gate keeps what the bundle's record said while it ran.
  const r = world({ config: { gate: ['cat "$LANEKIT_HOME/runs/demo/a.bundle.json" >> "$LANEKIT_HOME/seen.txt"', "test ! -f red.txt"] } });
  const id = review(r, "fine.txt");
  pushTo(r, "main", "red.txt", "x\n");
  const broken = tip(r, "main");
  const res = bundle(r);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /the gate fails on main, without any task of the bundle; nothing was pushed/);
  assert.equal(state(r, id), "review");
  assert.equal(tip(r, "main"), broken);
  assert.deepEqual(logged(r).slice(1), [
    `merged ${id}`,
    `gate 1/4 start: ${id}`,
    "gate 1/4 red in Ns: command failed: test ! -f red.txt",
    "gate on main without any task start: no task",
    "gate on main without any task red in Ns: command failed: test ! -f red.txt",
    "stopped: the gate fails on main, without any task of the bundle; nothing was pushed. Fix main first",
  ]);
  const seen = fs.readFileSync(path.join(r.env.root, "home-a", "seen.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(seen.map((x) => [x.activity, x.ids]), [[`bundle gate 1/4: ${id}`, [id]], ["bundle gate on main without any task", []]]);
});

test("the base branch is merged in first, and a conflict there pushes nothing and touches no task", () => {
  const w = world({ config: { landBranch: "next" }, work: "next" });
  const id = review(w, "task.txt");
  pushTo(w, "main", "hotfix.txt", "x\n");
  const out = lkOkIn(w.env, w.lane, ["bundle"]);
  assert.match(out, new RegExp(`^bundle [0-9a-f]{7} on next: 1 task\\(s\\) landed \\(${id}\\)`));
  assert.deepEqual(files(w, "next").sort(), ["hotfix.txt", "lanekit.json", "task.txt"]);
  assert.equal(git(w.origin, "rev-list", "--count", "--first-parent", "main..next").trim(), "1");

  const second = review(w, "more.txt");
  pushTo(w, "main", "clash.txt", "from main\n");
  pushTo(w, "next", "clash.txt", "from next\n");
  const before = tip(w, "next");
  const r = bundle(w);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /merging origin\/main into next conflicts in clash\.txt; nothing was pushed and no task was touched/);
  assert.equal(tip(w, "next"), before);
  assert.equal(state(w, second), "review");
  assert.equal(has(w, `refs/heads/review/${second}`), true);
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
});

test("a branch that changes a serial path which changed in the work branch since it was cut is sent back", () => {
  const w = world({ config: { serialPaths: ["migrations"] } });
  const undeclared = review(w, "migrations/0002_a.sql");
  const fine = review(w, "plain.txt");
  pushTo(w, "main", "migrations/0002_b.sql", "x\n");
  assert.deepEqual(lkOkIn(w.env, w.lane, ["bundle", "--dry-run"]).split("\n"), [
    `would bundle into main, in this order: ${fine}`,
    `would send back ${undeclared}: changes migrations, which changed in main since the branch was cut`,
  ]);
  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.equal(out[1], `sent back ${undeclared}: review/${undeclared} changes migrations, which changed in main since the branch was cut: rebase onto origin/main and redo that change on top`);
  assert.deepEqual([undeclared, fine].map((id) => state(w, id)), ["open", "landed"]);
  assert.deepEqual(files(w, "main").sort(), ["lanekit.json", "migrations/0002_b.sql", "plain.txt"]);

  const later = review(w, "migrations/0003_c.sql");
  lkOkIn(w.env, w.lane, ["bundle"]);
  assert.equal(state(w, later), "landed");
});

test("only ready tasks are taken: a red result, a missing branch, a missing precheck and --plan keep a task in review", () => {
  const w = world({ config: { precheck: ["true"] } });
  lkOk(w.env, ["new", "plan", "--id", "launch", "--title", "Launch", "--phases", "build"]);
  const unchecked = review(w, "unchecked.txt");
  const red = review(w, "redresult.txt");
  const planned = review(w, "planned.txt", { args: ["--plan", "launch", "--phase", "build"] });
  const ready = review(w, "ready.txt");
  const gone = lkOk(w.env, ["new", "task", "--title", "no branch"]);
  lkOk(w.env, ["set", gone, "state=review"]);
  for (const id of [red, planned, ready]) lkOk(w.env, ["set", id, `precheck=passed 2026-01-01T00:00:00.000Z ${tip(w, `review/${id}`)}`]);
  lkOk(w.env, ["set", red, "result_red=true"]);
  assert.deepEqual(lkOkIn(w.env, w.lane, ["bundle", "--dry-run"]).split("\n"), [
    `would bundle into main, in this order: ${ready}, ${planned}`,
    `waits ${unchecked}: no passing precheck for ${tip(w, `review/${unchecked}`).slice(0, 7)}`,
    `waits ${red}: its result is red`,
    `waits ${gone}: origin/review/${gone} does not exist`,
  ]);
  assert.match(lkOkIn(w.env, w.lane, ["bundle", "--plan", "launch"]), new RegExp(`1 task\\(s\\) landed \\(${planned}\\)`));
  assert.deepEqual([unchecked, red, planned, ready, gone].map((id) => state(w, id)), ["review", "review", "landed", "review", "review"]);
  assert.equal(bundle(w, "--plan", "nope").status, 1);
});

test("lk bundle needs a free dev lane and the full gate, and runs bundle.after of the machine's profile", () => {
  const w = world({ config: { sets: { light: { gate: ["true"] } } } });
  const id = review(w, "one.txt");
  const store = storeDir(w.env);
  const profile = (json) => {
    fs.mkdirSync(path.join(store, "config", "machines"), { recursive: true });
    fs.writeFileSync(path.join(store, "config", "machines", "m.json"), JSON.stringify(json));
    git(store, "add", "-A");
    git(store, "commit", "-q", "-m", "profile");
    git(store, "push", "-q", "origin", "HEAD");
  };
  assert.match(lkIn(w.env, w.env.proj, ["bundle"]).stderr, /lk bundle/);
  profile({ set: "light" });
  const light = bundle(w);
  assert.equal(light.status, 2);
  assert.match(light.stderr, /this machine's profile runs the light set, and lk bundle needs the full gate/);
  fs.writeFileSync(path.join(w.lane, "dirty.txt"), "x\n");
  profile({ bundle: { after: [`echo {base} > ${path.join(w.env.root, "after.txt")}`] } });
  assert.equal(bundle(w).status, 2);
  fs.rmSync(path.join(w.lane, "dirty.txt"));
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /1 task\(s\) landed/);
  assert.equal(state(w, id), "landed");
  assert.equal(fs.readFileSync(path.join(w.env.root, "after.txt"), "utf8"), "origin/main\n");
});

test("bundle order keeps a task after what it needs, by plan and phase", () => {
  const rec = (stem, fm) => ({ stem, fm: { kind: "task", state: "review", ...fm } });
  const plan = { stem: "p", fm: { kind: "plan", phases: ["a", "b"] } };
  const tasks = [rec("T-1", { plan: "p", phase: "b" }), rec("T-2", { plan: "p", phase: "a", depends_on: ["T-3"] }), rec("T-3", { plan: "p", phase: "b" }), rec("T-4", { stacked_on: ["T-9"] })];
  const st = { records: [plan, ...tasks], byId: new Map([plan, ...tasks].map((r) => [r.stem, r])), gaps: new Map() };
  assert.deepEqual(bundleOrder(st, tasks).map((r) => r.stem), ["T-4", "T-1", "T-3", "T-2"]);
  const found = readyTasks(st, { precheck: [], landBranch: "main" }, new Map(tasks.map((t) => [t.stem, "a".repeat(40)])), () => false);
  assert.deepEqual(found.ready.map((r) => r.stem), ["T-1", "T-3", "T-2"]);
  assert.deepEqual(found.waiting, [{ id: "T-4", why: "needs T-9, which is unknown and not in the bundle" }]);
});

test("the worker bundles when bundle.min tasks are ready, or when some are and nothing else is left", () => {
  const w = world({ config: { run: { models: { default: "m1" } }, bundle: { min: 2 } }, machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } } });
  const worker = () => lkOkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.equal(worker(), "tick: idle");
  const one = review(w, "one.txt");
  const waiting = lkOk(w.env, ["new", "task", "--title", "for a server lane", "--lane", "server"]);
  assert.match(worker(), new RegExp(`^demo:a tick: finished \\(bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${one}\\) after 1 gate run\\(s\\)\\)$`));
  assert.equal(state(w, one), "landed");
  assert.equal(state(w, waiting), "open");
  assert.equal(worker(), "tick: idle");
});

test("while the worker bundles, the lane's heartbeat names the gate that runs and the tasks it decides", () => {
  // The gate is green only once the heartbeat record in the store names it, within 10 seconds.
  const beat = '"$LANEKIT_HOME/stores/demo/activity/m/a.json"';
  const wait = `for i in $(seq 100); do grep -q '"activity": "bundle gate 1/4: ' ${beat} 2>/dev/null && cp ${beat} "$LANEKIT_HOME/beat.json" && exit 0; sleep 0.1; done; exit 1`;
  const w = world({ config: { gate: [wait], run: { models: { default: "m1" } }, bundle: { min: 2 } }, machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } } });
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  assert.match(lkOkIn(w.env, w.env.proj, ["run", "--once"]), /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/);
  const home = path.join(w.env.root, "home-a");
  const seen = JSON.parse(fs.readFileSync(path.join(home, "beat.json"), "utf8"));
  assert.equal(seen.activity, `bundle gate 1/4: ${ids.join(", ")}`);
  assert.equal(seen.heartbeatSec, 600);
  const now = JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "activity", "m", "a.json"), "utf8"));
  assert.equal(now.activity, "idle");
  assert.match(fs.readFileSync(path.join(home, "runs", "demo", "a.log"), "utf8"), new RegExp(`bundle gate 1/4 start: ${ids.join(", ")}\\n.*bundle gate 1/4 green in \\d+s\\n`));
});
