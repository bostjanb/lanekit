import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { aheadLine, workAhead } from "../src/branches.mjs";
import { bundleOrder, failingTests, messageOf, movedLine, newFailures, oneFile, passedTests, readyTasks, shortActivity, someIds, storeWaitSec } from "../src/bundle.mjs";
import { bootId, startOf } from "../src/lock.mjs";
import { workingPhase } from "../src/runner.mjs";
import { commitIn, git, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");

// A project whose gate is red while red.txt exists, a dev lane `a` to bundle in, and a
// plain clone `work` where the tests build review branches. A `config` function gets the
// paths of the world, for commands that need them.
function world({ config = {}, work = "main", machine = {} } = {}) {
  const env = setup();
  const origin = projectRepo(env, { gate: ["test ! -f red.txt"], ...(typeof config === "function" ? config(env) : config) });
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

// The profile of the machine, in the store.
function profile(w, json) {
  const store = storeDir(w.env);
  fs.mkdirSync(path.join(store, "config", "machines"), { recursive: true });
  fs.writeFileSync(path.join(store, "config", "machines", "m.json"), JSON.stringify(json));
  git(store, "add", "-A");
  git(store, "commit", "-q", "-m", "profile");
  git(store, "push", "-q", "origin", "HEAD");
}

// A command that plays a colleague in the clone `work`: the n-th time it runs it does
// rounds[n], and after the last round nothing. A round is a list of commits to push straight
// to `branch`, each { file, text, author } or { file, sh } for a change that `sh` makes, or
// a line of sh. As a gate command it moves the work branch while the gate runs.
function meanwhile(env, rounds, branch = "main") {
  const dir = path.join(env.root, "meanwhile");
  fs.mkdirSync(dir);
  const commit = ({ file, text = "x", author = "sam", sh = `mkdir -p "$(dirname ${file})" && echo '${text}' > ${file}` }) => `${sh} && git add -A && GIT_AUTHOR_NAME=${author} git commit -q -m 'add ${file}'`;
  rounds.forEach((round, n) => {
    const steps = typeof round === "string" ? [round] : [`git checkout -q -B meanwhile origin/${branch}`, ...round.map(commit), `git push -q origin HEAD:refs/heads/${branch}`];
    fs.writeFileSync(path.join(dir, `${n}.sh`), `${[`cd ${path.join(env.root, "work")}`, "git fetch -q origin", ...steps].join(" && ")}\n`);
  });
  fs.writeFileSync(path.join(dir, "run.sh"), `n=$(cat ${dir}/n 2>/dev/null || echo 0)\necho $((n + 1)) > ${dir}/n\nif [ -f ${dir}/$n.sh ]; then sh ${dir}/$n.sh; fi\n`);
  return `sh ${path.join(dir, "run.sh")}`;
}

// A PATH whose git does what `cases` say (lines of an sh case on "$*", with the real git in
// $REAL) and is the real git for the rest.
function fakeGit(w, cases) {
  const dir = path.join(w.env.root, "fakebin");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\nREAL=$(PATH="${process.env.PATH}" command -v git)\ncase "$*" in\n${cases}\nesac\nexec "$REAL" "$@"\n`, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH}`;
}

// The origin runs `body` before it takes a push to a ref that matches `refs` (a pattern of
// sh case); exit 1 in it refuses the push.
function originHook(w, body, refs = "refs/heads/main") {
  fs.mkdirSync(path.join(w.origin, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(w.origin, "hooks", "pre-receive"), `#!/bin/sh\nwhile read old new ref; do\ncase "$ref" in ${refs}) ;; *) continue ;; esac\n${body}\ndone\n`, { mode: 0o755 });
}

const item = (w, id) => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const state = (w, id) => /^state: (.+)$/m.exec(item(w, id))[1];
const tip = (w, ref) => git(w.origin, "rev-parse", ref).trim();
const has = (w, ref) => git(w.origin, "for-each-ref", ref).trim() !== "";
const files = (w, ref) => git(w.origin, "ls-tree", "-r", "--name-only", ref).trim().split("\n");
const bundle = (w, ...args) => lkIn(w.env, w.lane, ["bundle", ...args]);
const subject = (w, ref) => git(w.origin, "log", "-1", "--format=%s", ref).trim();
const firstParents = (w, range) => git(w.origin, "log", "--first-parent", "--format=%s", range).trim().split("\n");
const wipRefs = (w) => git(w.origin, "for-each-ref", "--format=%(refname)", "refs/wip").trim().split("\n").filter(Boolean);
const KEPT = "refs/wip/m/a/bundle-";
const SERVICE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-service.mjs");
const homeOf = (w) => path.join(w.env.root, "home-a");
// What the bundle and the worker wrote to the lane's run log, a line each.
const laneLog = (w) => fs.readFileSync(path.join(homeOf(w), "runs", "demo", "a.log"), "utf8").trim().split("\n");
// The lines the bundle logged, without the time, and with <sha> and Ns for a commit and the seconds.
const bundleLog = (w) =>
  laneLog(w)
    .filter((l) => /^\S+ bundle /.test(l))
    .map((l) => l.replace(/^\S+ bundle /, "").replace(/ in \d+s/, " in Ns").replace(/\b[0-9a-f]{7}\b/g, "<sha>"));
const beat = (w) => JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "activity", "m", "a.json"), "utf8"));
// A lock of this home held by a process that runs (this one), until the returned function is called.
function hold(w, name, pid = process.pid) {
  const file = path.join(homeOf(w), "locks", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(pid));
  return () => fs.rmSync(file, { force: true });
}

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
      `kept ${commit} at ${KEPT}${commit} on origin`,
      `pushed ${commit} to main: ${one}, ${three} after 4 gate run(s)`,
    ],
  );

  const seen = fs.readFileSync(path.join(home, "seen.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(seen.map((s) => s.activity), [`bundle gate 1/4: ${one}, ${bad}, ${three}`, `bundle gate 2/4: ${one}, ${bad}`, `bundle gate 3/4: ${one}`, `bundle gate 4/4: ${three}`]);
  assert.deepEqual(seen[3].ids, [three]);
  const status = fs.readFileSync(path.join(home, "status.txt"), "utf8");
  assert.match(status, new RegExp(`run a: bundle gate 2/4: ${one}, ${bad}`));
  // The lane's row names the gate where it would name a task; a lane that bundles holds no claim.
  assert.match(status, new RegExp(`^ +m:a +bundle gate 2/4: ${one}, ${bad} \\d+[sm]`, "m"));
  assert.doesNotMatch(status, /working, unclaimed/);
  assert.equal(fs.existsSync(path.join(home, "runs", "demo", "a.bundle.json")), false);
  assert.doesNotMatch(lkOkIn(w.env, w.lane, ["status"]), /bundle gate/);
});

// A gate that runs the tests of the checkout, outside the test runner that runs this file.
const NODE_GATE = "env -u NODE_TEST_CONTEXT node --test test/*.test.mjs";
const testFile = (...tests) => `import test from "node:test";\n${tests.map(([name, body]) => `test(${JSON.stringify(name)}, () => { ${body} });\n`).join("")}`;
const RED = 'throw new Error("no");';
// A test that is red the first time it runs; it keeps the locks it ran under in `file`.
const flaky = (file) => testFile(["flaky", `const fs = process.getBuiltinModule("node:fs"); const first = !fs.existsSync(${JSON.stringify(file)}); fs.appendFileSync(${JSON.stringify(file)}, "[" + (process.env.LANEKIT_EXCLUSIVE_HELD ?? "") + (fs.existsSync(process.env.LANEKIT_HOME + "/locks/heavy") ? " locked" : "") + "]"); if (first) throw new Error("flake");`]);

test("a bundle whose gate is red by a flake is not split and sends nothing back: the test file is green alone under the heavy lock, and the run record names it", () => {
  const w = world({ config: { gate: [NODE_GATE, "echo second >> \"$LANEKIT_HOME/second.txt\""] } });
  const ran = path.join(w.env.root, "flake.txt");
  pushTo(w, "main", "test/flake.test.mjs", flaky(ran));
  pushTo(w, "main", "test/fine.test.mjs", testFile(["fine", ""]));
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  const commit = tip(w, "main").slice(0, 7);
  assert.match(r.stdout, new RegExp(`^bundle ${commit} on main: 2 task\\(s\\) landed \\(${ids.join(", ")}\\) after 1 gate run\\(s\\)$`, "m"));
  assert.match(r.stdout, /^warning: test\/flake\.test\.mjs was red in the gate 1\/4 and is not the tasks': it is green alone$/m);
  assert.doesNotMatch(r.stdout, /sent back|left in review/);
  for (const id of ids) {
    assert.equal(state(w, id), "landed");
    assert.match(item(w, id), new RegExp(`— bundle ${commit} of 2 task\\(s\\); red in the gate and not theirs: test/flake\\.test\\.mjs \\(green alone\\)$`, "m"));
  }
  // Twice: in the gate without a lock, then alone under the heavy one. The command after it ran once.
  assert.equal(fs.readFileSync(ran, "utf8"), "[][heavy locked]");
  assert.equal(fs.readFileSync(path.join(homeOf(w), "second.txt"), "utf8"), "second\n");
  assert.equal(fs.existsSync(path.join(homeOf(w), "locks", "heavy")), false);
  assert.deepEqual(bundleLog(w).slice(3, -2), [
    `gate 1/4 start: ${ids.join(", ")}`,
    "gate 1/4: running test/flake.test.mjs again alone",
    "gate 1/4: test/flake.test.mjs is green alone, so it is not the tasks'",
    "gate 1/4 green in Ns, not counting test/flake.test.mjs",
  ]);
});

test("a flake in the gate after a move of the work branch does not stop the bundle", () => {
  const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "in.txt" }]])], bundle: { incomingGate: [NODE_GATE] } }) });
  pushTo(w, "main", "test/flake.test.mjs", flaky(path.join(w.env.root, "flake.txt")));
  const id = review(w, "one.txt");
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^bundle [0-9a-f]{7} on main: 1 task\(s\) landed .* incoming gate green\)$/m);
  assert.match(r.stdout, /^warning: test\/flake\.test\.mjs was red in the incoming gate after move 1\/3 and is not the tasks': it is green alone$/m);
  assert.equal(state(w, id), "landed");
});

test("a test red on the base too splits nothing, and a red task beside it is sent back for its own failures alone", () => {
  const w = world({ config: { gate: [NODE_GATE] } });
  pushTo(w, "main", "test/old.test.mjs", testFile(["old red", RED]));
  const one = review(w, "one.txt");
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(w, one), "landed");
  assert.match(item(w, one), /of 1 task\(s\); red in the gate and not theirs: test\/old\.test\.mjs \(red on main [0-9a-f]{7} too\)$/m);

  // A new failure in that file, and a test file the base does not have.
  const two = review(w, "two.txt");
  const same = review(w, "test/old.test.mjs", { text: testFile(["old red", RED], ["new red", RED]) });
  const own = review(w, "test/own.test.mjs", { text: testFile(["own red", RED]) });
  const again = bundle(w, "--json");
  assert.equal(again.status, 0, again.stderr);
  const out = JSON.parse(again.stdout.slice(again.stdout.lastIndexOf("\n{") + 1));
  assert.deepEqual(out.landed, [two]);
  assert.deepEqual(out.sentBack.map((x) => [x.id, /; (command failed: .*)$/.exec(x.why)?.[1]]), [
    [same, `command failed: ${NODE_GATE} (test/old.test.mjs: new red)`],
    [own, `command failed: ${NODE_GATE} (test/own.test.mjs)`],
  ]);
  assert.deepEqual(out.notTheirs.map((x) => x.file), ["test/old.test.mjs"]);
  // The base was seen without those failures, so no gate ran on it without any task.
  assert.doesNotMatch(bundleLog(w).join("\n"), /without any task/);
});

test("a gate run that did not complete is never passed: not for the flake it named before, and not for a file that is red on the base too", () => {
  const gate = "env -u NODE_TEST_CONTEXT node --test --test-reporter=tap --test-concurrency=1 test/*.test.mjs";
  const kill = 'process.kill(process.ppid, "SIGKILL");';
  const w = world({ config: { gate: [gate] } });
  pushTo(w, "main", "test/a.test.mjs", flaky(path.join(w.env.root, "flake.txt")));
  const id = review(w, "test/z.test.mjs", { text: testFile(["kills", kill]) });
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(w, id), "open");
  assert.ok(!files(w, "main").includes("test/z.test.mjs"));
  assert.ok(bundleLog(w).includes("gate 1/4: the run did not complete (exit 137), so the failure counts as the tasks'"));

  // Red in the gate, killed alone: what the base does there is another failure.
  const k = world({ config: { gate: [gate] } });
  pushTo(k, "main", "test/old.test.mjs", testFile(["old red", RED]));
  const ran = path.join(k.env.root, "ran.txt");
  const own = review(k, "test/old.test.mjs", { text: testFile(["old red", `const fs = process.getBuiltinModule("node:fs"); if (fs.existsSync(${JSON.stringify(ran)})) ${kill} fs.writeFileSync(${JSON.stringify(ran)}, ""); ${RED}`]) });
  const alone = bundle(k);
  assert.equal(alone.status, 0, alone.stderr);
  assert.equal(state(k, own), "open");
  assert.match(bundleLog(k).join("\n"), /gate 1\/4: test\/old\.test\.mjs did not complete alone \(exit 137\), so the failure counts as the tasks'\n/);
  assert.doesNotMatch(alone.stdout, /not the tasks'/);
});

test("a test red on the base does not stop a bundle with a task that is red alone for something else", () => {
  const w = world({ config: { gate: [NODE_GATE, "test ! -f lint.txt"] } });
  pushTo(w, "main", "test/old.test.mjs", testFile(["old red", RED]));
  const bad = review(w, "lint.txt");
  const good = review(w, "b.txt");
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([bad, good].map((id) => state(w, id)), ["open", "landed"]);
  assert.match(r.stdout, new RegExp(`^sent back ${bad}: .*; command failed: test ! -f lint\\.txt$`, "m"));
  assert.ok(bundleLog(w).some((l) => /^gate on main without any task green/.test(l)));

  // Red on the base in two commands: the second is run there after the first.
  const gates = ["one", "two"].map((d) => `env -u NODE_TEST_CONTEXT node --test ${d}/*.test.mjs`);
  const both = (w2) => ["one", "two"].forEach((d) => pushTo(w2, "main", `${d}/old.test.mjs`, testFile(["old red", RED])));
  const t = world({ config: { gate: gates } });
  both(t);
  const id = review(t, "a.txt");
  const twice = bundle(t);
  assert.equal(twice.status, 0, twice.stderr);
  assert.equal(state(t, id), "landed");

  // A task that puts the first right: the second is red there after a red command, so the
  // bundle cannot tell, and what it finds without any task is no reason to send it back.
  const f = world({ config: { gate: gates } });
  both(f);
  const fix = review(f, "one/old.test.mjs", { text: testFile(["old red", ""]) });
  const stops = bundle(f);
  assert.equal(stops.status, 2, stops.stdout);
  assert.match(stops.stderr, /the gate fails on main, without any task of the bundle/);
  assert.equal(state(f, fix), "review");
});

test("a gate script that reads LANEKIT_TEST_FILES runs the test file it named; one that does not know it is split as before", () => {
  const script = (reads) => `${reads ? 'if [ -n "$LANEKIT_TEST_FILES" ]; then cat "$LANEKIT_TEST_FILES" >> "$LANEKIT_HOME/alone.txt"; exit 0; fi\n' : ""}echo gate >> "$LANEKIT_HOME/gates.txt"\nif [ -f a.txt ] && [ -f b.txt ]; then printf 'Failed integration tests:\\n  - int/a.test.ts\\n  - int/b.test.ts\\n\\ndone\\n'; exit 1; fi\n`;
  const ready = (reads) => {
    const w = world({ config: { gate: ["sh gate.sh"] } });
    for (const file of ["int/a.test.ts", "int/b.test.ts"]) pushTo(w, "main", file, "x\n");
    pushTo(w, "main", "gate.sh", script(reads));
    return { w, ids: [review(w, "a.txt"), review(w, "b.txt")] };
  };
  const { w, ids } = ready(true);
  // A variable lk itself was started with reaches no gate run.
  const r = lkIn(w.env, w.lane, ["bundle"], "a", { LANEKIT_TEST_FILES: "/set/by/the/caller" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 task\(s\) landed .* after 1 gate run\(s\)$/m);
  assert.equal(fs.readFileSync(path.join(homeOf(w), "alone.txt"), "utf8"), "int/a.test.ts\nint/b.test.ts\n");
  assert.equal(fs.readFileSync(path.join(homeOf(w), "gates.txt"), "utf8"), "gate\n");
  assert.match(item(w, ids[0]), /not theirs: int\/a\.test\.ts \(green alone\), int\/b\.test\.ts \(green alone\)$/m);

  const { w: old } = ready(false);
  const split = bundle(old);
  assert.equal(split.status, 0, split.stderr);
  assert.match(split.stdout, /1 task\(s\) landed .*\n.*sent back /);
  assert.match(bundleLog(old).join("\n"), /gate 1\/4: cannot run int\/a\.test\.ts alone, so the failure counts as the tasks'\n/);
});

test("a gate script that reads LANEKIT_TEST_FILES is red for the files of its own list, and without a list for the tasks, whatever node --test names", () => {
  const node = 'env -u NODE_TEST_CONTEXT node --test';
  const alone = `if [ -n "$LANEKIT_TEST_FILES" ]; then for f in $(cat "$LANEKIT_TEST_FILES"); do case $f in *.ts) test ! -f bad.txt ;; *) ${node} $f ;; esac || exit 1; done; exit 0; fi\n`;
  const scripts = {
    // The flake of node's output and a file only the script's list has.
    list: `red=\n${node} test/*.test.mjs || red=test/a.test.mjs\nif [ -f bad.txt ]; then red="$red int/b.test.ts"; fi\nif [ -n "$red" ]; then echo 'Failed tests:'; printf '  %s\\n' $red; exit 1; fi\n`,
    // A step without tests is red, and only the flake beside it has a name.
    none: `red=0\nif [ -f bad.txt ]; then echo 'lint: bad.txt'; red=1; fi\n${node} test/*.test.mjs || red=1\nexit $red\n`,
  };
  for (const [kind, script] of Object.entries(scripts)) {
    const w = world({ config: { gate: ["sh gate.sh"] } });
    pushTo(w, "main", "test/a.test.mjs", flaky(path.join(w.env.root, "flake.txt")));
    pushTo(w, "main", "int/b.test.ts", "x\n");
    pushTo(w, "main", "gate.sh", `${alone}${script}`);
    const bad = review(w, "bad.txt");
    const good = review(w, "good.txt");
    const r = bundle(w);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([bad, good].map((id) => state(w, id)), ["open", "landed"], kind);
    assert.ok(!files(w, "main").includes("bad.txt"), kind);
    const log = bundleLog(w);
    if (kind === "list") {
      assert.ok(log.includes("gate 1/4: test/a.test.mjs is green alone, so it is not the tasks'"));
      assert.match(r.stdout, new RegExp(`^sent back ${bad}: .*; command failed: sh gate\\.sh \\(int/b\\.test\\.ts\\)$`, "m"));
    } else {
      assert.ok(log.includes("gate 1/4: the script lists no failed test file, so the failure counts as the tasks'"));
      assert.doesNotMatch(log.join("\n"), /again alone/);
    }
  }
});

test("a test that a helper file registers is not green alone because that file runs no test: the red task is sent back", () => {
  const w = world({ config: { gate: [NODE_GATE] } });
  pushTo(w, "main", "lib.mjs", "export const v = 1;\n");
  pushTo(w, "main", "test/contract.mjs", 'import test from "node:test";\nexport const contract = (v) => test("v is one", () => { if (v !== 1) throw new Error("no"); });\n');
  pushTo(w, "main", "test/a.test.mjs", 'import { contract } from "./contract.mjs";\nimport { v } from "../lib.mjs";\ncontract(v);\n');
  const bad = review(w, "lib.mjs", { text: "export const v = 2;\n" });
  const good = review(w, "good.txt");
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([bad, good].map((id) => state(w, id)), ["open", "landed"]);
  assert.match(git(w.origin, "show", "main:lib.mjs"), /v = 1/);
  assert.doesNotMatch(r.stdout, /green alone/);
  assert.ok(bundleLog(w).includes("gate 1/4: test/contract.mjs is green alone, but that run passed no test named v is one, so the failure counts as the tasks'"));
});

test("a list of failed test files that lk cannot read whole is the tasks': a line with a line number names its file, one that names no file sends the task back", () => {
  for (const [kind, line] of [["line number", "int/b.test.ts:12:3"], ["no file", "b.test.ts"]]) {
    const w = world({ config: { gate: ["sh gate.sh"] } });
    for (const file of ["test/a.test.ts", "int/b.test.ts"]) pushTo(w, "main", file, "x\n");
    // Alone, test/a.test.ts is green and int/b.test.ts red with bad.txt; together both are listed.
    pushTo(w, "main", "gate.sh", `if [ -n "$LANEKIT_TEST_FILES" ]; then grep -q int/b "$LANEKIT_TEST_FILES" && test -f bad.txt && exit 1; exit 0; fi\nif [ -f bad.txt ]; then printf 'Failed integration tests:\\n  test/a.test.ts\\n  ${line}\\n'; exit 1; fi\n`);
    const bad = review(w, "bad.txt");
    const good = review(w, "good.txt");
    const r = bundle(w);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([bad, good].map((id) => state(w, id)), ["open", "landed"], kind);
    assert.ok(!files(w, "main").includes("bad.txt"), kind);
    const log = bundleLog(w);
    if (kind === "no file") assert.ok(log.includes("gate 1/4: the list of failed tests has the line b.test.ts, which names no file of the checkout, so the failure counts as the tasks'"), log.join("\n"));
    else assert.match(r.stdout, new RegExp(`^sent back ${bad}: .*; command failed: sh gate\\.sh \\(int/b\\.test\\.ts\\)$`, "m"));
  }
});

test("a gate that says the same for tasks that share nothing is red for its environment: nothing is sent back, the split stops and one question is raised", () => {
  const open = (w) => lkOkIn(w.env, w.lane, ["inbox"]);
  const gate = (say) => [`for f in a b c d; do if [ -f $f.txt ]; then ${say}; echo "took $(date +%s)s"; exit 1; fi; done`];
  const w = world({ config: { gate: gate("echo 'APPLIED BUT ABSENT: 0771'") } });
  const ids = ["a.txt", "b.txt", "c.txt"].map((f) => review(w, f));
  const before = tip(w, "main");
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review", "review"]);
  assert.equal(tip(w, "main"), before);
  assert.doesNotMatch(r.stdout, /^sent back/m);
  const asked = /see (DEMO-\d+)$/m.exec(r.stdout)[1];
  assert.match(item(w, asked), /^kind: question$/m);
  assert.match(item(w, asked), /^ {4}APPLIED BUT ABSENT: 0771$/m);
  assert.match(open(w), /The bundle gate fails the same way for tasks that share nothing/);
  assert.match(bundleLog(w).join("\n"), new RegExp(`red alone ${ids[0]}: .*\\n(.*\\n)*stops splitting: .* said the same for ${ids[0]} and for ${ids[1]}; asked as ${asked}`));

  // A second bundle that ends so raises no second question.
  const twice = bundle(w);
  assert.match(twice.stdout, new RegExp(`see ${asked}$`, "m"));
  assert.equal(open(w).match(/The bundle gate fails/g).length, 1);

  // What differs between the tasks is the tasks': each is sent back.
  const own = world({ config: { gate: gate("echo \"broken by $f\"") } });
  const bad = ["a.txt", "b.txt"].map((f) => review(own, f));
  const back = bundle(own);
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual(bad.map((id) => state(own, id)), ["open", "open"]);
  assert.doesNotMatch(open(own), /The bundle gate/);
});

test("two reds that name different failing tests are not the gate's environment, however alike their last lines are", () => {
  const gate = "env -u NODE_TEST_CONTEXT node --test --test-reporter=tap test/*.test.mjs || exit 1";
  const ready = (body) => {
    const w = world({ config: { gate: [gate] } });
    for (const f of ["a", "b", "c", "d", "e", "f"]) pushTo(w, "main", `test/${f}.test.mjs`, testFile([`${f} fine`, ""]));
    return { w, ids: body(w) };
  };
  const own = ready((w) => ["a", "b"].map((f) => review(w, `test/${f}.test.mjs`, { text: testFile([`${f} red`, RED]) })));
  const r = bundle(own.w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(own.ids.map((id) => state(own.w, id)), ["open", "open"]);
  assert.doesNotMatch(lkOkIn(own.w.env, own.w.lane, ["inbox"]), /The bundle gate/);

  // The same test for both is.
  const same = ready((w) => {
    pushTo(w, "main", "test/a.test.mjs", testFile(["needs the database", `if (process.getBuiltinModule("node:fs").readdirSync(".").some((f) => f.endsWith(".txt"))) ${RED}`]));
    return ["one.txt", "two.txt"].map((f) => review(w, f));
  });
  const env = bundle(same.w);
  assert.equal(env.status, 0, env.stderr);
  assert.deepEqual(same.ids.map((id) => state(same.w, id)), ["review", "review"]);
  assert.match(lkOkIn(same.w.env, same.w.lane, ["inbox"]), /The bundle gate fails the same way/);
});

test("an earlier command that is red when run again after the base is red with its own output", () => {
  const w = world({ config: { gate: ["sh early.sh", NODE_GATE, "true"] } });
  pushTo(w, "main", "test/old.test.mjs", testFile(["old red", RED]));
  // Red with both tasks; with the first alone green once, then as it is with the second.
  pushTo(w, "main", "early.sh", 'if [ -f a.txt ] && [ -f b.txt ]; then echo both; exit 1; fi\nif [ -f b.txt ] || { [ -f a.txt ] && [ -f "$LANEKIT_HOME/ran" ]; }; then echo "the database is gone"; exit 1; fi\nif [ -f a.txt ]; then touch "$LANEKIT_HOME/ran"; fi\n');
  const ids = [review(w, "a.txt"), review(w, "b.txt")];
  const r = bundle(w);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(bundleLog(w).includes("gate 2/4: the earlier command sh early.sh is red when run again"));
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review"]);
  const asked = /see (DEMO-\d+)$/m.exec(r.stdout)[1];
  assert.match(item(w, asked), /^ {4}the database is gone$/m);
  assert.doesNotMatch(item(w, asked), /old red/);
});

test("the failing tests of an output: node's spec and TAP reporters and a list of failed test files; the new ones; a run of one file", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-failing-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "test/a.test.mjs"), `${testFile(["old red", RED], ["fine", ""])}import { describe, it } from "node:test";\ndescribe("group", () => { it("inner red", () => { ${RED} }); });\ntest("later", { todo: true }, () => { ${RED} });\ntest("some day", { todo: "not yet" }, () => { ${RED} });\n`);
  fs.writeFileSync(path.join(dir, "test/b.test.mjs"), `${RED}\n`);
  for (const reporter of ["spec", "tap"]) {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const r = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, "test/a.test.mjs", "test/b.test.mjs"], { cwd: dir, env, encoding: "utf8" });
    assert.deepEqual(failingTests(r.stdout, dir).map((f) => [f.file, f.name]), [["test/a.test.mjs", "old red"], ["test/a.test.mjs", "inner red"], ["test/b.test.mjs", null]], reporter);
    assert.deepEqual([...passedTests(r.stdout)], ["fine"], reporter);
  }
  assert.deepEqual(failingTests("\x1b[31mFailed integration tests (2):\x1b[0m\n\n  - test/a.test.mjs\n  test/none.mjs test/b.test.mjs:3:1\n\nfailed to load file test/c\n", dir).map((f) => f.file), ["test/a.test.mjs", "test/b.test.mjs"]);
  // A line in the list that names no file of the checkout is one lk could not read.
  assert.deepEqual(failingTests("Failed tests:\n  test/a.test.mjs\n  failed to load file test/c\n", dir).map((f) => [f.file, f.name, f.unread ?? false]), [["test/a.test.mjs", null, false], ["", "failed to load file test/c", true]]);
  assert.deepEqual(failingTests("Failed to read file test/a.test.mjs\n", dir), []);
  // A list adds the files that no named test is in.
  const both = failingTests("test at test/a.test.mjs:2:1\n✖ old red (1.5ms)\n  Error: no\n\nFailed tests:\n  test/a.test.mjs\n  test/b.test.mjs\n", dir);
  assert.deepEqual(both.map((f) => [f.file, f.name]), [["test/a.test.mjs", "old red"], ["test/b.test.mjs", null]]);
  assert.deepEqual(newFailures(both, [{ file: "test/a.test.mjs", name: "old red" }]).map((f) => f.file), ["test/b.test.mjs"]);

  const f = (file, name) => ({ file, name });
  assert.deepEqual(newFailures([f("a", "old"), f("a", "new"), f("a", "old")], [f("a", "old")]), [f("a", "new"), f("a", "old")]);
  assert.deepEqual(newFailures([f("a", "x"), f("b", null)], [f("a", null), f("b", "y")]), [f("b", null)]);
  assert.equal(newFailures([], [f("a", "x")]), null);
  assert.equal(newFailures([f("a", "x")], []), null);

  const one = (line) => oneFile(line, "test/a.test.mjs", dir)?.line ?? null;
  assert.equal(one("env -u X node --test test/*.test.mjs"), "env -u X node --test 'test/a.test.mjs'");
  assert.equal(one("node --import ./s.mjs --test --test-timeout=9 test/a.test.mjs test/b.test.mjs"), "node --import ./s.mjs --test --test-timeout=9 'test/a.test.mjs'");
  for (const line of ["node --test --import ./s.mjs test/*.mjs", "node --test $F", "node --test a.mjs && true", "npm test", "node --test --test-name-pattern x test/a.mjs", "node --test --test-shard=2/2 test/*.mjs", "node --test-shard=2/2 --test test/*.mjs", ...["lines", "branches", "functions"].map((x) => `node --test --experimental-test-coverage --test-coverage-${x}=60 test/*.mjs`), "node --test-coverage-lines=60 --test test/*.mjs"]) assert.equal(one(line), null, line);
  assert.equal(oneFile("node --test test/*.mjs", "test/none.mjs", dir), null);
  assert.equal(oneFile("node --test", "../x.mjs", dir), null);

  assert.equal(messageOf("at 2026-01-02T03:04:05Z abc1234\nred in 5.2s\n\n"), messageOf("at 2026-01-03T13:04:05Z def5678\nred in 61s\n"));
  assert.equal(messageOf("\n"), "");
});

test("lk status reads a bundle's record only of the process that wrote it, and prints it on one line", () => {
  const w = world();
  const file = path.join(homeOf(w), "runs", "demo", "a.bundle.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A record as a bundle writes it, of this process.
  const mine = { pid: process.pid, start: startOf(process.pid) ?? undefined, boot: bootId() ?? undefined, phase: "bundle gate 1/4:", ids: ["DEMO-0001"], activity: "bundle gate 1/4: DEMO-0001", since: new Date().toISOString() };
  const status = (change) => {
    fs.writeFileSync(file, `${JSON.stringify({ ...mine, ...change })}\n`);
    return lkOkIn(w.env, w.lane, ["status"]);
  };
  assert.match(status({}), /^run a: bundle gate 1\/4: DEMO-0001$/m);

  // A line break in a text does not make a row of its own.
  const broken = status({ activity: "bundle gate 1/4: DEMO-0001\nrun b: implement DEMO-0009" });
  assert.match(broken, /^run a: bundle gate 1\/4: DEMO-0001 \/ run b: implement DEMO-0009$/m);
  assert.doesNotMatch(broken, /^\s*run b:/m);

  // The pid runs, but it is not the process that wrote the record: it started at another
  // time, or the record does not say when its writer started.
  if (mine.start !== undefined) {
    assert.doesNotMatch(status({ start: mine.start - 3600 }), /bundle gate/);
    assert.doesNotMatch(status({ start: undefined }), /bundle gate/);
    assert.doesNotMatch(status({ start: String(mine.start) }), /bundle gate/);
  }
  if (mine.boot !== undefined) assert.doesNotMatch(status({ boot: "another-boot" }), /bundle gate/);
  const gone = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(gone.status, 0);
  assert.doesNotMatch(status({ pid: gone.pid }), /bundle gate/);

  // A file that is not such a record.
  for (const change of [{ ids: "DEMO-0001" }, { ids: [1] }, { phase: undefined }, { activity: "gate 1/4: DEMO-0001" }, { pid: String(process.pid) }]) {
    assert.doesNotMatch(status(change), /gate 1\/4/, JSON.stringify(change));
  }
  fs.writeFileSync(file, "not json\n");
  assert.doesNotMatch(lkOkIn(w.env, w.lane, ["status"]), /run a:/);
});

test("a bundle's activity names three tasks at most, and fewer where a row has less room", () => {
  assert.equal(someIds(["A"]), "A");
  assert.equal(someIds(["A", "B", "C"]), "A, B, C");
  assert.equal(someIds(["A", "B", "C", "D"]), "A, B, C and 1 more");
  assert.equal(someIds(["A", "B", "C", "D"], 1), "A and 3 more");
  const ids = ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004", "DEMO-0005"];
  const now = { phase: "bundle gate 2/4:", ids, activity: "bundle gate 2/4: DEMO-0001, DEMO-0002, DEMO-0003 and 2 more" };
  assert.equal(shortActivity(now, 80), now.activity);
  assert.equal(shortActivity(now, now.activity.length), now.activity);
  assert.equal(shortActivity(now, now.activity.length - 1), "bundle gate 2/4: DEMO-0001, DEMO-0002 and 3 more");
  assert.equal(shortActivity(now, 40), "bundle gate 2/4: DEMO-0001 and 4 more");
  assert.equal(shortActivity(now, 30), "bundle gate 2/4: 5 task(s)");
  assert.equal(shortActivity(now, 0), "bundle gate 2/4: 5 task(s)");
  const landing = { phase: "bundle landing", ids: ids.slice(0, 2), activity: "bundle landing DEMO-0001, DEMO-0002" };
  assert.equal(shortActivity(landing, 35), "bundle landing DEMO-0001, DEMO-0002");
  assert.equal(shortActivity(landing, 34), "bundle landing 2 task(s)", "one task and 1 more is no shorter than both");
  assert.equal(shortActivity({ phase: "bundle gate 1/4:", ids: [], activity: "bundle gate 1/4" }, 5), "bundle gate 1/4");
});

test("a bundle of many tasks: the record and lk status name the first three and how many follow, the log names all, and lk status --json is as without a bundle", () => {
  const w = world({
    config: (env) => {
      const home = path.join(env.root, "home-a");
      const lk = `"${process.execPath}" "${BIN}"`;
      return { gate: [`cp ${path.join(home, "runs", "demo", "a.bundle.json")} ${path.join(home, "seen.json")}`, `${lk} status > ${path.join(home, "status.txt")}`, `${lk} status --json > ${path.join(home, "status.json")}`] };
    },
  });
  const ids = Array.from({ length: 5 }, (_, i) => review(w, `f${i}.txt`));
  const before = JSON.parse(lkOkIn(w.env, w.lane, ["status", "--json"]));
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /5 task\(s\) landed/);
  const home = homeOf(w);
  const short = `bundle gate 1/4: ${ids.slice(0, 3).join(", ")} and 2 more`;
  const seen = JSON.parse(fs.readFileSync(path.join(home, "seen.json"), "utf8"));
  assert.equal(seen.activity, short);
  assert.equal(seen.phase, "bundle gate 1/4:");
  assert.deepEqual(seen.ids, ids);
  const status = fs.readFileSync(path.join(home, "status.txt"), "utf8");
  assert.match(status, new RegExp(`^run a: ${short}$`, "m"));
  // The age follows the tasks in the lane's row, which is not cut before it.
  assert.match(status, new RegExp(`^ +m:a +${short} \\d+[sm]  `, "m"));
  assert.ok(bundleLog(w).includes(`gate 1/4 start: ${ids.join(", ")}`));
  // The bundle is in the text only: --json is the store's state, as it is without a bundle.
  const during = JSON.parse(fs.readFileSync(path.join(home, "status.json"), "utf8"));
  assert.deepEqual(during.runs, before.runs);
  const row = (json) => json.lanesAndHosts.machines[0].actors.find((a) => a.actor === "m:a");
  assert.deepEqual({ ...row(during), checkout: null }, { ...row(before), checkout: null }, "the lane's row differs only by its tree, which has the bundle's merges");
  assert.equal(row(during).current, null);
  assert.doesNotMatch(JSON.stringify(during), /bundle gate/);
});

test("the bundle's record names the phase and the tasks while it merges, gates, lands and runs bundle.after", () => {
  const w = world({ config: (env) => ({ gate: [`cat ${path.join(env.root, "home-a", "runs", "demo", "a.bundle.json")} >> ${path.join(env.root, "seen.txt")}`] }) });
  const record = path.join(homeOf(w), "runs", "demo", "a.bundle.json");
  const keep = `cat ${record} >> ${path.join(w.env.root, "seen.txt")}`;
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  // Kept at the first task's merge, in the gate, by the origin at the push, and by bundle.after.
  originHook(w, keep);
  profile(w, { bundle: { after: [keep, "echo no >&2; exit 1", "touch never.txt"] } });
  const merge = `"merge --no-ff --no-edit --no-verify -m merge ${ids[0]}: "*) ${keep};;`;
  const r = lkIn(w.env, w.lane, ["bundle"], "a", { PATH: fakeGit(w, merge) });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split("\n");
  assert.match(out[0], /2 task\(s\) landed/);
  assert.match(out[1], /^warning: bundle\.after: command failed: echo no >&2; exit 1/);
  const seen = fs.readFileSync(path.join(w.env.root, "seen.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const list = ids.join(", ");
  assert.deepEqual(
    seen.map((x) => [x.phase, x.activity]),
    [
      ["bundle merging", `bundle merging ${list}`],
      ["bundle gate 1/4:", `bundle gate 1/4: ${list}`],
      ["bundle landing", `bundle landing ${list}`],
      ["bundle after:", `bundle after: ${list}`],
    ],
  );
  for (const x of seen) {
    assert.deepEqual(x.ids, ids);
    assert.ok(Number.isInteger(x.pid) && x.pid !== process.pid);
    assert.equal(x.start, startOf(process.pid) === null ? undefined : x.start);
    assert.match(x.since, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  }
  assert.equal(new Set(seen.map((x) => `${x.pid} ${x.start} ${x.boot}`)).size, 1);
  assert.deepEqual(bundleLog(w).slice(-3).map((l) => l.replace(/: command failed.*/, ": command failed")), [`pushed <sha> to main: ${list} after 1 gate run(s)`, `after start: ${list}`, "after failed in Ns: command failed"]);
  assert.equal(fs.existsSync(path.join(w.env.proj, "never.txt")), false);
  assert.equal(fs.existsSync(record), false);
});

test("a log entry is one line: a gate command of several lines is joined as the lines of a refusal are", () => {
  const w = world({ config: { gate: ["true\ntest ! -f red.txt"] } });
  const bad = review(w, "red.txt");
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), new RegExp(`^nothing bundled after 1 gate run\\(s\\)\\nsent back ${bad}: `));
  for (const line of laneLog(w)) assert.match(line, /^\d{4}-\d\d-\d\dT\S+ bundle /);
  const red = ["gate 1/4 red in Ns: command failed: true / test ! -f red.txt", `sent back ${bad}: the gate failed with ${bad} merged into main; command failed: true / test ! -f red.txt`];
  assert.deepEqual(bundleLog(w).filter((l) => l.includes("command failed")), red);
});

test("a lane log or a record that cannot be written does not stop a bundle or change how it ends", (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes a read-only file");
  const landed = (w, ids, out) => {
    assert.match(out[0], new RegExp(`^bundle [0-9a-f]{7} on main: ${ids.length} task\\(s\\) landed \\(${ids.join(", ")}\\) after 1 gate run\\(s\\)$`));
    for (const id of ids) {
      assert.equal(state(w, id), "landed");
      assert.equal(has(w, `refs/heads/review/${id}`), false);
    }
    assert.deepEqual(wipRefs(w), []);
    assert.equal(git(w.lane, "status", "--porcelain", "--branch").trim(), "## lane/a...origin/main");
    assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), tip(w, "main"));
    assert.deepEqual(fs.readdirSync(path.join(homeOf(w), "locks")), [], "the landing lock is given back");
  };
  const warning = (code) => new RegExp(`^warning: the bundle's log or record could not be written \\(${code}: .*\\), so the lane log and lk status miss some or all of this bundle$`);
  const runs = (w) => path.join(homeOf(w), "runs", "demo");

  // The log is read-only before the bundle starts: every entry is left out, and it is said once.
  const closed = world();
  const two = [review(closed, "one.txt"), review(closed, "two.txt")];
  fs.mkdirSync(runs(closed), { recursive: true });
  fs.writeFileSync(path.join(runs(closed), "a.log"), "");
  fs.chmodSync(path.join(runs(closed), "a.log"), 0o444);
  const first = lkOkIn(closed.env, closed.lane, ["bundle"]).split("\n");
  landed(closed, two, first);
  assert.equal(first.length, 2);
  assert.match(first[1], warning("EACCES"));
  assert.equal(fs.readFileSync(path.join(runs(closed), "a.log"), "utf8"), "");
  assert.deepEqual(fs.readdirSync(runs(closed)), ["a.log"]);

  // The log becomes read-only at the push: the tasks are marked landed all the same.
  const late = world();
  const ids = [review(late, "one.txt"), review(late, "two.txt")];
  originHook(late, `chmod 444 ${path.join(runs(late), "a.log")}`);
  const second = lkOkIn(late.env, late.lane, ["bundle"]).split("\n");
  landed(late, ids, second);
  assert.match(second[1], warning("EACCES"));
  assert.equal(bundleLog(late).at(-1), "kept <sha> at refs/wip/m/a/bundle-<sha> on origin");
  assert.deepEqual(fs.readdirSync(runs(late)), ["a.log"]);

  // The record cannot be written or removed: a folder with a file in it is in its place.
  const blocked = world();
  const one = [review(blocked, "one.txt")];
  fs.mkdirSync(path.join(runs(blocked), "a.bundle.json"), { recursive: true });
  fs.writeFileSync(path.join(runs(blocked), "a.bundle.json", "x"), "");
  const third = lkOkIn(blocked.env, blocked.lane, ["bundle"]).split("\n");
  landed(blocked, one, third);
  assert.equal(third.filter((l) => l.startsWith("warning:")).length, 1);
  assert.deepEqual(fs.readdirSync(runs(blocked)).sort(), ["a.bundle.json", "a.log"], "no half-written record is left");
  assert.equal(bundleLog(blocked).at(-1), `pushed <sha> to main: ${one[0]} after 1 gate run(s)`);

  // The folder of the runs cannot be made: a file is in its place.
  const none = world();
  const id = [review(none, "one.txt")];
  fs.writeFileSync(path.join(homeOf(none), "runs"), "");
  const fourth = lkOkIn(none.env, none.lane, ["bundle"]).split("\n");
  landed(none, id, fourth);
  assert.equal(fourth.filter((l) => l.startsWith("warning:")).length, 1);

  // A bundle that stops says why it stopped, not that its log could not be written.
  const stopped = world();
  const left = review(stopped, "one.txt");
  fs.mkdirSync(runs(stopped), { recursive: true });
  fs.writeFileSync(path.join(runs(stopped), "a.log"), "");
  fs.chmodSync(path.join(runs(stopped), "a.log"), 0o444);
  originHook(stopped, "echo 'main is locked' >&2; exit 1");
  const r = bundle(stopped);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /main is locked/);
  assert.doesNotMatch(r.stderr, /EACCES/);
  assert.equal(state(stopped, left), "review");
  assert.equal(git(stopped.lane, "status", "--porcelain", "--branch").trim(), "## lane/a...origin/main");
  assert.deepEqual(fs.readdirSync(path.join(homeOf(stopped), "locks")), []);
});

test("LANEKIT_STORE_WAIT_SEC is a number of seconds above 0: another value stops lk bundle before it does anything", () => {
  const w = world();
  const id = review(w, "one.txt");
  const before = tip(w, "main");
  for (const value of ["0", "0.0", "-5", "abc", "1e1", "Infinity"]) {
    const r = lkIn(w.env, w.lane, ["bundle"], "a", { LANEKIT_STORE_WAIT_SEC: value });
    assert.equal(r.status, 1, value);
    assert.equal(r.stderr.trim().split("\n")[0], `lk: LANEKIT_STORE_WAIT_SEC must be a number of seconds above 0, not ${JSON.stringify(value)}`);
    assert.equal(r.stdout, "");
  }
  assert.equal(state(w, id), "review");
  assert.equal(tip(w, "main"), before);
  assert.deepEqual(wipRefs(w), []);
  assert.equal(fs.existsSync(path.join(homeOf(w), "runs")), false, "no log, no record");
  assert.equal(fs.existsSync(path.join(homeOf(w), "locks", "land-demo.lock")), false);

  const kept = process.env.LANEKIT_STORE_WAIT_SEC;
  try {
    for (const [value, sec] of [[undefined, 300], ["", 300], ["  ", 300], [" 2 ", 2], ["0.5", 0.5], ["600", 600]]) {
      if (value === undefined) delete process.env.LANEKIT_STORE_WAIT_SEC;
      else process.env.LANEKIT_STORE_WAIT_SEC = value;
      assert.equal(storeWaitSec(), sec, JSON.stringify(value));
    }
  } finally {
    if (kept === undefined) delete process.env.LANEKIT_STORE_WAIT_SEC;
    else process.env.LANEKIT_STORE_WAIT_SEC = kept;
  }
  const ok = lkIn(w.env, w.lane, ["bundle"], "a", { LANEKIT_STORE_WAIT_SEC: " 2 " });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(state(w, id), "landed");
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
  assert.match(lkIn(w.env, w.env.proj, ["bundle"]).stderr, /lk bundle/);
  profile(w, { set: "light" });
  const light = bundle(w);
  assert.equal(light.status, 2);
  assert.match(light.stderr, /this machine's profile runs the light set, and lk bundle needs the full gate/);
  fs.writeFileSync(path.join(w.lane, "dirty.txt"), "x\n");
  profile(w, { bundle: { after: [`echo {base} > ${path.join(w.env.root, "after.txt")}`] } });
  assert.equal(bundle(w).status, 2);
  fs.rmSync(path.join(w.lane, "dirty.txt"));
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /1 task\(s\) landed/);
  assert.equal(state(w, id), "landed");
  assert.equal(fs.readFileSync(path.join(w.env.root, "after.txt"), "utf8"), "origin/main\n");
  assert.deepEqual(bundleLog(w).slice(-2), [`after start: ${id}`, "after done in Ns"]);
});

test("a bundle holds the landing lock of its project: a held one refuses it, the lock of another project and land.lock do not", () => {
  const w = world();
  const id = review(w, "one.txt");
  const before = tip(w, "main");
  const locks = path.join(w.env.root, "home-a", "locks");
  fs.mkdirSync(locks, { recursive: true });
  const hold = (name) => fs.writeFileSync(path.join(locks, name), String(process.pid));
  hold("land-demo.lock");
  const held = bundle(w);
  assert.equal(held.status, 2);
  assert.match(held.stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\)`));
  assert.equal(state(w, id), "review");
  assert.equal(tip(w, "main"), before);

  fs.rmSync(path.join(locks, "land-demo.lock"));
  hold("land-other.lock");
  hold("land.lock");
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /1 task\(s\) landed/);
  assert.equal(state(w, id), "landed");
  assert.deepEqual(fs.readdirSync(locks).sort(), ["land-other.lock", "land.lock"]);
});

test("a work branch that moved during the gate gets the bundle built again on its new tip, the incoming gate runs with the incoming files, and the bundle lands", () => {
  const log = (env) => path.join(env.root, "gates.log");
  const w = world({
    config: (env) => ({
      gate: [`echo "full [$LANEKIT_INCOMING_FILES]" >> ${log(env)}`, meanwhile(env, [[{ file: "deploy/a.txt" }, { file: "docs/café.txt", author: "kim" }, { file: "new.txt", sh: "git mv old.txt new.txt" }]])],
      bundle: { incomingGate: [`echo incoming >> ${log(env)}`, `cp "$LANEKIT_INCOMING_FILES" ${path.join(env.root, "incoming.txt")}`] },
    }),
  });
  pushTo(w, "main", "old.txt", "a file that is long enough\nfor git to see\nthat it was renamed\n");
  profile(w, { bundle: { after: [`echo "after [$LANEKIT_INCOMING_FILES]" >> ${log(w.env)}`] } });
  const one = review(w, "one.txt");
  const two = review(w, "two.txt");
  const before = tip(w, "main");

  // A variable that lk itself was started with reaches no gate.
  const r = lkIn(w.env, w.lane, ["bundle"], "a", { LANEKIT_INCOMING_FILES: "/set/by/the/caller" });
  assert.equal(r.status, 0, r.stderr);
  const commit = tip(w, "main");
  assert.equal(r.stdout.trim(), `bundle ${commit.slice(0, 7)} on main: 2 task(s) landed (${one}, ${two}) after 1 gate run(s); main moved by 3 commit(s) by sam, kim during the gate (bundle built again on it, incoming gate green)`);
  // The first-parent line of the work branch: what came in, then one bundle commit on it.
  assert.deepEqual(firstParents(w, `${before}..main`), [`bundle: ${one}, ${two}`, "add new.txt", "add docs/café.txt", "add deploy/a.txt"]);
  assert.equal(subject(w, "main^2"), `merge ${two}: add two.txt`);
  for (const file of ["deploy/a.txt", "new.txt", "one.txt", "two.txt"]) assert.ok(files(w, "main").includes(file), file);
  for (const id of [one, two]) {
    assert.equal(state(w, id), "landed");
    assert.match(item(w, id), new RegExp(`landed commits=${tip(w, "main^1")}\\.\\.${commit} — bundle ${commit.slice(0, 7)} of 2 task\\(s\\)`));
    assert.equal(has(w, `refs/heads/review/${id}`), false);
  }
  assert.deepEqual(wipRefs(w), []);
  assert.equal(fs.readFileSync(log(w.env), "utf8"), "full []\nincoming\nafter []\n");
  // One path per line as it is, and both paths of a renamed file.
  assert.equal(fs.readFileSync(path.join(w.env.root, "incoming.txt"), "utf8"), "deploy/a.txt\ndocs/café.txt\nnew.txt\nold.txt\n");
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), tip(w, "main"));
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
  // The log has each step after the first gate: the move, the commit built again, its gate
  // and the commands of bundle.after.
  assert.deepEqual(bundleLog(w).slice(-11), [
    `gate 1/4 start: ${one}, ${two}`,
    "gate 1/4 green in Ns",
    `kept <sha> at ${KEPT}<sha> on origin`,
    "main moved by 3 commit(s) by sam, kim during the gate",
    "built again on <sha> as <sha>",
    `incoming gate after move 1/3 start: ${one}, ${two}`,
    "incoming gate after move 1/3 green in Ns",
    `kept <sha> at ${KEPT}<sha> on origin`,
    `pushed <sha> to main: ${one}, ${two} after 1 gate run(s) and 1 after a move`,
    `after start: ${one}, ${two}`,
    "after done in Ns",
  ]);
});

test("after a move the work branch shows the incoming commits and one bundle commit, and reads as such ahead of the base", () => {
  const w = world({ config: (env) => ({ landBranch: "next", gate: [meanwhile(env, [[{ file: "c1.txt" }, { file: "c2.txt", author: "kim" }, { file: "c3.txt", author: "kim" }]], "next")] }), work: "next" });
  const one = review(w, "one.txt");
  const two = review(w, "two.txt");
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /next moved by 3 commit\(s\) by kim, sam during the gate \(bundle built again on it, full gate green\)$/);
  assert.deepEqual(firstParents(w, "main..next"), [`bundle: ${one}, ${two}`, "add c3.txt", "add c2.txt", "add c1.txt"]);
  git(w.lane, "fetch", "-q", "origin");
  const ahead = workAhead(w.lane, "main", "next");
  assert.deepEqual([ahead.commits, ahead.bundles, ahead.tasks, ahead.direct], [4, 1, 2, 3]);
  assert.match(aheadLine("next", "main", ahead), /^next is 2 tasks in 1 bundle and 3 commits landed without one ahead of main/);
});

test("without bundle.incomingGate the full gate runs again on the new tip, and the worker's tick line is lk's own line, whatever the gate wrote", () => {
  const worker = (gate) => world({ config: (env) => ({ run: { models: { default: "m1" } }, bundle: { min: 1 }, gate: gate(env) }), machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } } });
  const w = worker((env) => [`echo full >> ${path.join(env.root, "gates.log")}`, `echo "$LANEKIT_INCOMING_FILES" >> ${path.join(env.root, "gates.log")}`, meanwhile(env, [[{ file: "deploy/a.txt" }]])]);
  const one = review(w, "one.txt");
  const line = lkOkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.match(line, new RegExp(`^demo:a tick: finished \\(bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${one}\\) after 1 gate run\\(s\\); main moved by 1 commit\\(s\\) by sam during the gate \\(bundle built again on it, full gate green\\)\\)$`));
  assert.equal(state(w, one), "landed");
  assert.deepEqual(files(w, "main").sort(), ["deploy/a.txt", "lanekit.json", "one.txt"]);
  const log = fs.readFileSync(path.join(w.env.root, "gates.log"), "utf8").split("\n");
  assert.deepEqual([log[0], log[1], log[2]], ["full", "", "full"]);
  assert.match(log[3], /lk-incoming-.*files$/);
  assert.equal(fs.existsSync(log[3]), false);

  // A gate that writes to stderr before lk refuses: the tick line is the refusal.
  const c = worker((env) => ["echo 'warn: a noisy gate' >&2", meanwhile(env, [[{ file: "f.txt", text: "from sam" }]])]);
  const left = review(c, "f.txt", { text: "from the task\n" });
  assert.match(lkOkIn(c.env, c.env.proj, ["run", "--once"]), /^demo:a tick: error \(lk bundle: lk: main moved by 1 commit\(s\) by sam during the gate; merging the tasks of the bundle into the new tip conflicts in f\.txt, so nothing was pushed and no task was touched; the gated commit is kept at refs\/wip\/m\/a\/bundle-[0-9a-f]{7} on origin: land it by hand, or run lk bundle again\)$/);
  assert.equal(state(c, left), "review");
});

test("a moved work branch that the tasks conflict with stops the bundle: nothing pushed, no task touched, the gated commit kept under refs/wip", () => {
  const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "f.txt", text: "from sam" }]])] }) });
  const id = review(w, "f.txt", { text: "from the task\n" });
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by sam during the gate; merging the tasks of the bundle into the new tip conflicts in f.txt, so nothing was pushed and no task was touched; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.equal(kept, `${KEPT}${tip(w, kept).slice(0, 7)}`);
  assert.equal(subject(w, kept), `bundle: ${id}`);
  assert.equal(subject(w, "main"), "add f.txt");
  assert.equal(state(w, id), "review");
  assert.equal(has(w, `refs/heads/review/${id}`), true);
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), tip(w, "main"));
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
});

test("a work branch that was rewritten during the gate stops the bundle; one that only went back is pushed forward as before", () => {
  // main has bad.txt when the bundle starts; during the gate someone replaces that commit.
  const w = world({ config: (env) => ({ gate: [meanwhile(env, ["git checkout -q -B meanwhile origin/main~1 && echo x > good.txt && git add -A && git commit -q -m 'add good.txt' && git push -q --force origin HEAD:refs/heads/main"])] }) });
  pushTo(w, "main", "bad.txt", "x\n");
  const built = tip(w, "main");
  const id = review(w, "one.txt");
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main was rewritten during the gate; its new tip ${tip(w, "main").slice(0, 7)} does not have ${built.slice(0, 7)}, which the bundle is built on, so nothing was pushed and no task was touched; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.deepEqual(files(w, "main").sort(), ["good.txt", "lanekit.json"]);
  assert.equal(subject(w, kept), `bundle: ${id}`);
  assert.equal(state(w, id), "review");
  assert.equal(has(w, `refs/heads/review/${id}`), true);

  const back = world({ config: (env) => ({ gate: [meanwhile(env, ["git push -q --force origin origin/main~1:refs/heads/main"])] }) });
  pushTo(back, "main", "bad.txt", "x\n");
  const landed = review(back, "one.txt");
  assert.match(lkOkIn(back.env, back.lane, ["bundle"]), new RegExp(`^bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${landed}\\) after 1 gate run\\(s\\)$`));
  assert.deepEqual(files(back, "main").sort(), ["bad.txt", "lanekit.json", "one.txt"]);
  assert.deepEqual(wipRefs(back), []);
});

test("a red incoming gate pushes nothing and sends no task back; the message names the kept commit", () => {
  const w = world({ config: (env) => ({ gate: ["test ! -f red.txt", meanwhile(env, [[{ file: "incoming.txt" }]])], bundle: { incomingGate: ["test ! -f incoming.txt"] } }) });
  const id = review(w, "one.txt");
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by sam during the gate; lk built the bundle again on the new tip, and the incoming gate is red there (command failed: test ! -f incoming.txt), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before main moved; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.equal(subject(w, kept), `bundle: ${id}`);
  assert.deepEqual(files(w, kept).sort(), ["lanekit.json", "one.txt"]);
  assert.equal(subject(w, "main"), "add incoming.txt");
  assert.equal(state(w, id), "review");
  assert.doesNotMatch(item(w, id), /## Rejected/);
  assert.equal(has(w, `refs/heads/review/${id}`), true);
  assert.deepEqual(bundleLog(w).slice(-6), [
    `kept <sha> at ${KEPT}<sha> on origin`,
    "main moved by 1 commit(s) by sam during the gate",
    "built again on <sha> as <sha>",
    `incoming gate after move 1/3 start: ${id}`,
    "incoming gate after move 1/3 red in Ns: command failed: test ! -f incoming.txt",
    `stopped: ${r.stderr.trim().replace(/^lk: /, "").replace(/\b[0-9a-f]{7}\b/g, "<sha>")}`,
  ]);
});

test("a work branch that moves again gets the bundle built on the newer tip, up to bundle.maxPushRetries; past it the bundle stops and keeps what it gated last", () => {
  const again = (bundleBlock) => {
    const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "a.txt" }], [{ file: "b.txt", author: "kim" }]])], ...bundleBlock }) });
    return { w, id: review(w, "one.txt") };
  };
  for (const block of [{}, { bundle: { maxPushRetries: 2 } }]) {
    const { w, id } = again(block);
    const before = tip(w, "main");
    const r = bundle(w, "--json");
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(r.stdout);
    assert.deepEqual([json.landed, json.gates, json.incomingGates, json.warnings], [[id], 1, 2, []]);
    assert.match(json.moved[0].commit, /^[0-9a-f]{40}$/);
    assert.deepEqual(json.moved, [
      { refused: false, commits: 1, authors: ["sam"], files: 1, tip: tip(w, "main~2"), commit: json.moved[0].commit, gate: "full" },
      { refused: false, commits: 1, authors: ["kim"], files: 1, tip: tip(w, "main~1"), commit: tip(w, "main"), gate: "full" },
    ]);
    assert.equal(json.commit, tip(w, "main"));
    // One bundle commit on the newest tip, not a merge on a merge.
    assert.deepEqual(firstParents(w, `${before}..main`), [`bundle: ${id}`, "add b.txt", "add a.txt"]);
    assert.equal(subject(w, "main^2"), `merge ${id}: add one.txt`);
    assert.equal(git(w.origin, "log", "--format=%s", "main").split("\n").filter((s) => s.startsWith("bundle: ")).length, 1);
    assert.match(item(w, id), new RegExp(`landed commits=${tip(w, "main~1")}\\.\\.${json.commit} `));
    assert.deepEqual(files(w, "main").sort(), ["a.txt", "b.txt", "lanekit.json", "one.txt"]);
    assert.deepEqual(wipRefs(w), []);
    assert.equal(state(w, id), "landed");
  }

  const { w, id } = again({ bundle: { maxPushRetries: 1 } });
  const r = bundle(w);
  assert.equal(r.status, 2);
  // The ref of the first gated commit went when the second was kept.
  const kept = wipRefs(w);
  assert.equal(kept.length, 1);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by kim during the gate; this bundle was built again on a new tip 1 time(s) and bundle.maxPushRetries is 1, so nothing was pushed and no task was touched; the gated commit is kept at ${kept[0]} on origin: land it by hand, or run lk bundle again`);
  assert.equal(kept[0], `${KEPT}${tip(w, kept[0]).slice(0, 7)}`);
  assert.equal(subject(w, kept[0]), `bundle: ${id}`);
  assert.equal(subject(w, `${kept[0]}^1`), "add a.txt");
  assert.deepEqual(files(w, kept[0]).sort(), ["a.txt", "lanekit.json", "one.txt"]);
  assert.deepEqual(files(w, "main").sort(), ["a.txt", "b.txt", "lanekit.json"]);
  assert.equal(state(w, id), "review");

  const never = again({ bundle: { maxPushRetries: 0 } });
  const stopped = bundle(never.w);
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /^lk: main moved by 1 commit\(s\) by sam during the gate; this bundle was built again on a new tip 0 time\(s\) and bundle\.maxPushRetries is 0, so nothing was pushed/);
  assert.equal(subject(never.w, wipRefs(never.w)[0]), `bundle: ${never.id}`);
  assert.equal(state(never.w, never.id), "review");
});

test("a push refused because the work branch moved is built again and pushed; a push refused for another reason fails in one line and keeps the gated commit", () => {
  const w = world();
  const id = review(w, "one.txt");
  const mark = path.join(w.env.root, "raced");
  const env = "unset GIT_DIR GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES";
  originHook(w, `if [ ! -f ${mark} ]; then touch ${mark}; (${env}; ${meanwhile(w.env, [[{ file: "raced.txt", author: "kim" }]])}) < /dev/null; echo 'fetch first' >&2; exit 1; fi`);
  const out = lkOkIn(w.env, w.lane, ["bundle"]);
  assert.match(out, new RegExp(`^bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${id}\\) after 1 gate run\\(s\\); push refused: main moved by 1 commit\\(s\\) by kim \\(bundle built again on it, full gate green\\)$`));
  assert.deepEqual(firstParents(w, "main~2..main"), [`bundle: ${id}`, "add raced.txt"]);
  assert.deepEqual(files(w, "main").sort(), ["lanekit.json", "one.txt", "raced.txt"]);
  assert.deepEqual(wipRefs(w), []);
  assert.equal(state(w, id), "landed");
  assert.deepEqual(bundleLog(w).slice(-7), [
    `kept <sha> at ${KEPT}<sha> on origin`,
    "push refused: main moved by 1 commit(s) by kim",
    "built again on <sha> as <sha>",
    `full gate after move 1/3 start: ${id}`,
    "full gate after move 1/3 green in Ns",
    `kept <sha> at ${KEPT}<sha> on origin`,
    `pushed <sha> to main: ${id} after 1 gate run(s) and 1 after a move`,
  ]);

  const locked = world();
  const left = review(locked, "one.txt");
  const before = tip(locked, "main");
  originHook(locked, "echo 'main is locked' >&2; exit 1");
  const r = bundle(locked);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(locked);
  const said = r.stderr.trim();
  assert.ok(said.startsWith("lk: the push of the bundle to main failed (remote: main is locked"), said);
  assert.ok(said.endsWith(`), so no task landed; the gated commit is kept at ${kept} on origin; run lk bundle again`), said);
  assert.equal(said.split("\n").length, 1);
  assert.equal(kept, `${KEPT}${tip(locked, kept).slice(0, 7)}`);
  assert.equal(subject(locked, kept), `bundle: ${left}`);
  assert.equal(tip(locked, "main"), before);
  assert.equal(state(locked, left), "review");
  assert.equal(bundleLog(locked).at(-1), `stopped: ${said.replace(/^lk: /, "").replace(/\b[0-9a-f]{7}\b/g, "<sha>")}`);
});

test("a push that reached the origin and reported a failure counts as pushed, and a fetch that fails does not stop the push", () => {
  const lost = world();
  const id = review(lost, "one.txt");
  // The push of a commit by its sha is the bundle's; the store pushes HEAD.
  const hangUp = `"push origin "[0-9a-f]*":refs/heads/main") "$REAL" "$@"; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 1;;`;
  const r = lkIn(lost.env, lost.lane, ["bundle"], "a", { PATH: fakeGit(lost, hangUp) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `bundle ${tip(lost, "main").slice(0, 7)} on main: 1 task(s) landed (${id}) after 1 gate run(s)`);
  assert.equal(subject(lost, "main"), `bundle: ${id}`);
  assert.equal(state(lost, id), "landed");
  assert.deepEqual(wipRefs(lost), []);

  // The same, and someone pushed on the bundle before lk looked: the bundle is in the work branch.
  const under = world();
  const below = review(under, "one.txt");
  const late = meanwhile(under.env, [[{ file: "late.txt" }]]);
  const thenMore = `"push origin "[0-9a-f]*":refs/heads/main") "$REAL" "$@"; ${late}; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 1;;`;
  const u = lkIn(under.env, under.lane, ["bundle"], "a", { PATH: fakeGit(under, thenMore) });
  assert.equal(u.status, 0, u.stderr);
  assert.deepEqual(firstParents(under, "main~2..main"), ["add late.txt", `bundle: ${below}`]);
  assert.equal(u.stdout.trim(), `bundle ${tip(under, "main~1").slice(0, 7)} on main: 1 task(s) landed (${below}) after 1 gate run(s)`);
  assert.match(item(under, below), new RegExp(`landed commits=${tip(under, "main~2")}\\.\\.${tip(under, "main~1")} `));
  assert.equal(state(under, below), "landed");
  assert.deepEqual(wipRefs(under), []);

  const noFetch = '"fetch --quiet origin +refs/heads/main:"*) echo "fatal: unable to access the origin" >&2; exit 128;;';
  const blind = world();
  const landed = review(blind, "one.txt");
  const ok = lkIn(blind.env, blind.lane, ["bundle"], "a", { PATH: fakeGit(blind, noFetch) });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(subject(blind, "main"), `bundle: ${landed}`);
  assert.equal(state(blind, landed), "landed");

  // The work branch moved and lk cannot see by how much: the origin refuses the push.
  const moved = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "a.txt" }]])] }) });
  const left = review(moved, "one.txt");
  const no = lkIn(moved.env, moved.lane, ["bundle"], "a", { PATH: fakeGit(moved, noFetch) });
  assert.equal(no.status, 2);
  assert.match(no.stderr, /^lk: the push of the bundle to main failed \(.*\), so no task landed; the gated commit is kept at refs\/wip\/m\/a\/bundle-[0-9a-f]{7} on origin; run lk bundle again\n$/);
  assert.equal(subject(moved, "main"), "add a.txt");
  assert.equal(state(moved, left), "review");
});

test("a gated commit that cannot be kept on origin does not stop the bundle: it lands with a warning, and a failure says where the commit is", () => {
  const w = world();
  const id = review(w, "one.txt");
  originHook(w, "echo 'no wip here' >&2; exit 1", "refs/wip/*");
  const [head, warning, ...rest] = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  const short = tip(w, "main").slice(0, 7);
  assert.equal(head, `bundle ${short} on main: 1 task(s) landed (${id}) after 1 gate run(s)`);
  assert.match(warning, new RegExp(`^warning: the gated commit ${short} was not kept on origin: writing ${KEPT}${short} to origin failed \\(.*pre-receive hook declined.*\\)$`));
  assert.deepEqual(rest, []);
  assert.equal(state(w, id), "landed");

  // A machine name that makes no ref name: the same warning, with git's reason.
  const odd = world({ machine: { machine: "a..b" } });
  const other = review(odd, "one.txt");
  const said = lkOkIn(odd.env, odd.lane, ["bundle"]).split("\n");
  assert.match(said[0], new RegExp(`1 task\\(s\\) landed \\(${other}\\)`));
  assert.match(said[1], /^warning: the gated commit [0-9a-f]{7} was not kept on origin: writing refs\/wip\/a\.\.b\/a\/bundle-[0-9a-f]{7} to origin failed \(.+\)$/);
  assert.equal(state(odd, other), "landed");

  const closed = world();
  const left = review(closed, "one.txt");
  originHook(closed, "echo 'closed' >&2; exit 1", "refs/wip/*|refs/heads/main");
  const r = bundle(closed);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^lk: the push of the bundle to main failed \(.*\), so no task landed; the gated commit [0-9a-f]{7} is only in the reflog of lane a, as writing refs\/wip\/m\/a\/bundle-[0-9a-f]{7} to origin failed \(.*pre-receive hook declined.*\); run lk bundle again\n$/);
  const gated = /the gated commit ([0-9a-f]{7})/.exec(r.stderr)[1];
  assert.equal(git(closed.lane, "log", "-1", "--format=%s", gated).trim(), `bundle: ${left}`);
  assert.deepEqual(wipRefs(closed), []);
  assert.equal(state(closed, left), "review");
});

test("when a later gated commit cannot be kept, the refusal says which commit the ref on origin holds", () => {
  const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "a.txt" }], [{ file: "b.txt" }]])], bundle: { maxPushRetries: 1 } }) });
  const id = review(w, "one.txt");
  const mark = path.join(w.env.root, "once");
  originHook(w, `if [ -f ${mark} ]; then echo 'wip is closed' >&2; exit 1; fi; touch ${mark}`, "refs/wip/*");
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept, ...more] = wipRefs(w);
  assert.deepEqual(more, []);
  const first = tip(w, kept).slice(0, 7);
  const said = /; the gated commit ([0-9a-f]{7}) is only in the reflog of lane a, as writing (\S+) to origin failed \(.*\); (\S+) on origin holds the earlier gated commit ([0-9a-f]{7}): land it by hand, or run lk bundle again\n$/.exec(r.stderr);
  assert.ok(said, r.stderr);
  assert.deepEqual([said[2], said[3], said[4]], [`${KEPT}${said[1]}`, kept, first]);
  assert.notEqual(said[1], first);
  assert.deepEqual(files(w, kept).sort(), ["lanekit.json", "one.txt"]);
  assert.equal(git(w.lane, "log", "-1", "--format=%s", said[1]).trim(), `bundle: ${id}`);
  assert.equal(git(w.lane, "log", "-1", "--format=%s", `${said[1]}^1`).trim(), "add a.txt");
  assert.equal(state(w, id), "review");
});

test("the tasks are marked landed before the kept ref is deleted, and a deletion that fails is a warning", () => {
  const w = world();
  const id = review(w, "one.txt");
  const seen = path.join(w.env.root, "state-at-delete");
  originHook(w, `if [ "$new" = 0000000000000000000000000000000000000000 ]; then grep '^state:' ${path.join(storeDir(w.env), "items", `${id}.md`)} >> ${seen}; echo 'no deleting' >&2; exit 1; fi`, "refs/wip/*");
  const [head, warning] = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.match(head, new RegExp(`1 task\\(s\\) landed \\(${id}\\)`));
  const [kept] = wipRefs(w);
  assert.match(warning, new RegExp(`^warning: could not delete ${kept} on origin: .*pre-receive hook declined`));
  // One deletion, and the task was landed when it came.
  assert.equal(fs.readFileSync(seen, "utf8"), "state: landed\n");
  assert.equal(tip(w, kept), tip(w, "main"));
  assert.equal(state(w, id), "landed");
});

test("the line of a moved work branch names a few authors and counts the rest", () => {
  assert.equal(movedLine("main", { refused: true, commits: 7, authors: ["sam", "kim", "ana", "jo", "lee"] }), "push refused: main moved by 7 commit(s) by sam, kim, ana and 2 more");
  assert.equal(movedLine("next", { refused: false, commits: 3, authors: ["sam", "kim", "ana"] }), "next moved by 3 commit(s) by sam, kim, ana during the gate");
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

// A project the worker bundles in, with `gate` as its gate and `min` ready tasks as its threshold.
const workerWorld = (gate, min = 2) => world({ config: { gate, run: { models: { default: "m1" } }, bundle: { min } }, machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } } });
const BEAT = '"$LANEKIT_HOME/stores/demo/activity/m/a.json"';
// A gate step that is green once the heartbeat record in the store checkout names gate 1, within 10 seconds.
const beatNamesGate = `for i in $(seq 100); do grep -q '"activity": "bundle gate 1/4: ' ${BEAT} 2>/dev/null && exit 0; sleep 0.1; done; exit 1`;

test("while the worker bundles, the lane's heartbeat names the gate that runs, and lk status and lk worker status say so", () => {
  // Once the heartbeat names the gate, the gate keeps the record and what the two commands
  // print. They read the checkout as it is: a sync of theirs would write beside the worker.
  const lk = `LANEKIT_FRESH_SEC=600 "${process.execPath}" "${BIN}"`;
  const service = `LANEKIT_SERVICE_RUNNER="${SERVICE}" LANEKIT_SERVICE_PLATFORM=darwin FAKE_SERVICE_LOG="$LANEKIT_HOME/service.log" FAKE_SERVICE_RULES='${JSON.stringify([{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }])}'`;
  const gate = [beatNamesGate, `cp ${BEAT} "$LANEKIT_HOME/beat.json"`, `${lk} status > "$LANEKIT_HOME/status.txt"`, `${service} ${lk} worker status > "$LANEKIT_HOME/worker.txt"`];
  const w = workerWorld(gate);
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  assert.match(lkOkIn(w.env, w.env.proj, ["run", "--once"]), /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/);
  const home = homeOf(w);
  const seen = JSON.parse(fs.readFileSync(path.join(home, "beat.json"), "utf8"));
  assert.equal(seen.activity, `bundle gate 1/4: ${ids.join(", ")}`);
  assert.equal(seen.heartbeatSec, 600);
  const status = fs.readFileSync(path.join(home, "status.txt"), "utf8");
  assert.match(status, new RegExp(`run a: bundle gate 1/4: ${ids.join(", ")}`));
  assert.match(status, new RegExp(`^ +m:a +bundle gate 1/4: ${ids.join(", ")} for \\d+m, heartbeat \\d+m ago`, "m"));
  assert.doesNotMatch(status, /working, unclaimed|no heartbeat/);
  const worker = fs.readFileSync(path.join(home, "worker.txt"), "utf8").split("\n");
  assert.match(worker[0], /^worker: working \(pid 99\)/);
  assert.match(worker[1], new RegExp(`^a: bundle gate 1/4: ${ids.join(", ")}, heartbeat \\d+m ago$`));
  assert.equal(beat(w).activity, "idle");
  assert.match(laneLog(w).join("\n"), new RegExp(`bundle gate 1/4 start: ${ids.join(", ")}\\n.*bundle gate 1/4 green in \\d+s\\n`));
  assert.equal(workingPhase(seen.activity), true, "a record a killed worker left is replaced as one of a task is");
});

test("a gate that outlasts the heartbeat interval keeps the lane's heartbeat: the worker writes the same phase again", () => {
  // The interval is a minute at least, so the gate makes the record old in the store checkout
  // and waits, up to 10 seconds, for the worker to write it again.
  const old = "2000-01-01T00:00:00.000Z";
  const aged = `sed 's/"heartbeat": "[^"]*"/"heartbeat": "${old}"/' ${BEAT} > ${BEAT}.aged && mv ${BEAT}.aged ${BEAT}`;
  const again = `for i in $(seq 100); do grep -q '"heartbeat": "${old}"' ${BEAT} || exit 0; sleep 0.1; done; exit 1`;
  const w = workerWorld([beatNamesGate, `cp ${BEAT} "$LANEKIT_HOME/beat-1.json"`, aged, again, `cp ${BEAT} "$LANEKIT_HOME/beat-2.json"`]);
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  assert.match(lkOkIn(w.env, w.env.proj, ["run", "--once"]), /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/);
  const [first, second] = ["beat-1.json", "beat-2.json"].map((f) => JSON.parse(fs.readFileSync(path.join(homeOf(w), f), "utf8")));
  assert.equal(second.activity, `bundle gate 1/4: ${ids.join(", ")}`);
  assert.equal(second.since, first.since, "the phase did not change, so its start does not move");
  assert.ok(Date.parse(second.heartbeat) > Date.parse(first.heartbeat), `${second.heartbeat} is after ${first.heartbeat}`);
  const subjects = git(storeDir(w.env), "log", "--format=%s").split("\n");
  assert.equal(subjects.filter((x) => x === `activity(m:a): bundle gate 1/4: ${ids.join(", ")}`).length, 2, subjects.join("\n"));
  assert.deepEqual(subjects.filter((x) => x.startsWith("edit:")), []);
  assert.equal(beat(w).activity, "idle");
});

test("the worker puts its heartbeat off while the store lock is held and writes it at the next poll after", (t) => {
  // The gate waits until the worker has put its write off, up to 10 seconds, lets another
  // poll pass, sees that the record is still not written, frees the lock and waits for the record.
  const lock = '"$LANEKIT_HOME/locks/store-demo.lock"';
  const log = '"$LANEKIT_HOME/runs/demo/a.log"';
  const putOff = `grep -q 'activity write put off: waiting for pid' ${log}`;
  const held = `for i in $(seq 100); do ${putOff} && break; sleep 0.1; done; ${putOff} || exit 1; sleep 1.5; if grep -q '"activity": "bundle' ${BEAT} 2>/dev/null; then exit 1; fi; rm ${lock}`;
  const w = workerWorld([held, beatNamesGate]);
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  hold(w, "store-demo.lock");
  assert.match(lkOkIn(w.env, w.env.proj, ["run", "--once"]), /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/);
  for (const id of ids) assert.equal(state(w, id), "landed");
  assert.equal(beat(w).activity, "idle");
  // The lock held here puts the gate's write off; the bundle's own lock, around a task it
  // marks landed, may put a later write off as well, so only the first is counted.
  const put = laneLog(w).filter((l) => l.includes("activity write put off"));
  const mine = put.filter((l) => l.includes(` waiting for pid ${process.pid} `));
  assert.equal(mine.length, 1, "one line for a write that waits, however many polls it waits");
  assert.match(mine[0], new RegExp(`^\\S+ activity write put off: waiting for pid ${process.pid} \\(unknown command\\) since unknown$`));
  for (const l of put.filter((x) => !mine.includes(x))) assert.match(l, /^\S+ activity write put off: waiting for m:a \(lk bundle: mark DEMO-\d+ landed\) since \S+$/);
  t.diagnostic(`writes put off for the bundle's own lock: ${put.length - mine.length}`);
  assert.deepEqual(fs.readdirSync(path.join(homeOf(w), "locks")).filter((n) => n.startsWith("store-")), []);
});

test("a bundle waits for the store lock before a store write, takes over one whose holder is gone, and past the wait says what is left to do", () => {
  // Held by a process that runs, and freed two seconds after the gate: the bundle waits.
  const w = world({ config: (env) => ({ gate: [`(sleep 2; rm "${path.join(env.root, "home-a", "locks", "store-demo.lock")}") > /dev/null 2>&1 &`] }) });
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  hold(w, "store-demo.lock");
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), /2 task\(s\) landed/);
  for (const id of ids) assert.equal(state(w, id), "landed");
  assert.deepEqual(bundleLog(w).slice(-2), [`mark ${ids[0]} landed waits for the store lock: waiting for pid ${process.pid} (unknown command) since unknown`, `pushed <sha> to main: ${ids.join(", ")} after 1 gate run(s)`].reverse());

  // Left by a process that is gone: taken over at once, with one line.
  const gone = spawnSync(process.execPath, ["-e", ""]);
  const stale = world();
  const id = review(stale, "one.txt");
  hold(stale, "store-demo.lock", gone.pid);
  const took = bundle(stale);
  assert.equal(took.status, 0, took.stderr);
  assert.match(took.stderr, new RegExp(`^lk: took over the stale lock store-demo\\.lock of pid ${gone.pid}: that pid is not running$`, "m"));
  assert.equal(state(stale, id), "landed");

  // Held past the wait while a task is sent back: nothing is pushed and no task is touched.
  const red = world();
  const bad = review(red, "red.txt");
  const before = tip(red, "main");
  const free = hold(red, "store-demo.lock");
  const back = lkIn(red.env, red.lane, ["bundle"], "a", { LANEKIT_STORE_WAIT_SEC: "1" });
  assert.equal(back.status, 2);
  assert.equal(back.stderr.trim(), `lk: the store lock stayed held (lk gave up after 1s waiting for pid ${process.pid} (unknown command) since unknown), so ${bad} was not sent back and nothing was pushed; run lk bundle again`);
  assert.equal(state(red, bad), "review");
  assert.equal(tip(red, "main"), before);
  free();

  // Held past the wait after the push: the bundle is on the work branch, and the message
  // names the tasks, the command that marks them, and what stays on origin.
  const late = world();
  const left = [review(late, "one.txt"), review(late, "two.txt")];
  const release = hold(late, "store-demo.lock");
  const r = lkIn(late.env, late.lane, ["bundle"], "a", { LANEKIT_STORE_WAIT_SEC: "1" });
  assert.equal(r.status, 2);
  const commit = tip(late, "main");
  assert.equal(subject(late, "main"), `bundle: ${left.join(", ")}`);
  assert.equal(
    r.stderr.trim(),
    `lk: the store lock stayed held (lk gave up after 1s waiting for pid ${process.pid} (unknown command) since unknown), so the bundle ${commit.slice(0, 7)} is on main without these tasks marked landed: ${left.join(", ")}; lk reconcile --apply marks them; their review branches stay on origin (lk reconcile --apply deletes them only with branches.deleteMerged, once the base branch holds them), and so does ${KEPT}${commit.slice(0, 7)}, which nothing deletes: git push origin :${KEPT}${commit.slice(0, 7)} does`,
  );
  for (const x of left) assert.equal(state(late, x), "review");
  release();
  // What the message says is what happens: the tasks are marked, the branches and the ref stay.
  lkOkIn(late.env, late.env.proj, ["reconcile", "--apply"]);
  for (const x of left) assert.equal(state(late, x), "landed");
  for (const x of left) assert.equal(has(late, `refs/heads/review/${x}`), true);
  assert.deepEqual(wipRefs(late), [`${KEPT}${commit.slice(0, 7)}`]);
  git(late.lane, "push", "-q", "origin", `:${KEPT}${commit.slice(0, 7)}`);
  assert.deepEqual(wipRefs(late), []);
});

test("the worker's heartbeat and a bundle that marks its tasks landed meet at a slow store and take turns: every task lands", (t) => {
  const w = workerWorld(["true"], 2);
  const ids = Array.from({ length: 8 }, (_, i) => review(w, `f${i}.txt`));
  // A push to the store takes most of a second, and a write holds the store lock that long.
  fs.mkdirSync(path.join(w.env.remote, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(w.env.remote, "hooks", "pre-receive"), "#!/bin/sh\nsleep 0.7\n", { mode: 0o755 });
  // The origin takes the bundle's push once the worker holds the lock to write `bundle
  // landing` (it waits up to 10 seconds), so the bundle comes to mark its first task while
  // that write runs: the two want the store at the same time in every run.
  const lock = path.join(homeOf(w), "locks", "store-demo.lock");
  originHook(w, `for i in $(seq 200); do grep -q 'lk run: activity bundle landing' ${lock} 2>/dev/null && break; sleep 0.05; done`);
  const line = lkOkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.match(line, new RegExp(`^demo:a tick: finished \\(bundle [0-9a-f]{7} on main: 8 task\\(s\\) landed \\(${ids.join(", ")}\\) after 1 gate run\\(s\\)\\)$`));
  const commit = tip(w, "main");
  for (const id of ids) {
    assert.equal(state(w, id), "landed", id);
    assert.match(item(w, id), new RegExp(`landed commits=[0-9a-f]{40}\\.\\.${commit} — bundle ${commit.slice(0, 7)} of 8 task\\(s\\)`));
    assert.equal(has(w, `refs/heads/review/${id}`), false);
  }
  // Each write is a commit of its own on the store's remote, and nothing is left behind.
  const store = storeDir(w.env);
  assert.equal(git(store, "status", "--porcelain").trim(), "");
  assert.equal(git(store, "rev-parse", "HEAD").trim(), git(w.env.remote, "rev-parse", "main").trim());
  const subjects = git(store, "log", "--format=%s", "-40").trim().split("\n");
  for (const id of ids) assert.equal(subjects.filter((x) => x.startsWith(`done(${id}): `)).length, 1, `one commit marks ${id} landed`);
  assert.deepEqual(subjects.filter((x) => x.startsWith("edit: ")), []);
  // The heartbeat names the first three tasks and how many follow, whatever the phase.
  const beats = subjects.filter((x) => x.startsWith("activity(m:a): bundle "));
  assert.ok(beats.includes(`activity(m:a): bundle landing ${ids.slice(0, 3).join(", ")} and 5 more`), beats.join("\n"));
  for (const x of beats) assert.match(x, / and 5 more$/);
  const log = laneLog(w);
  assert.deepEqual(log.filter((l) => l.includes("activity write failed")), []);
  assert.match(log.join("\n"), /lk bundle -> 0\n/);
  assert.equal(beat(w).activity, "idle");
  assert.deepEqual(fs.readdirSync(path.join(homeOf(w), "locks")).filter((n) => n.startsWith("store-")), []);
  // The two met: the bundle waited for the worker's write, or a write of the worker was put off.
  const count = (text) => log.filter((l) => l.includes(text)).length;
  const met = { waited: count("waits for the store lock: waiting for m:a (lk run: activity bundle "), putOff: count("activity write put off: waiting for m:a (lk bundle: mark ") };
  t.diagnostic(`heartbeat writes of the worker during the bundle: ${beats.length}; store writes of the bundle that waited for the worker: ${met.waited}; writes of the worker put off for the bundle: ${met.putOff}`);
  assert.ok(met.waited + met.putOff >= 1, `the worker and the bundle did not want the store at the same time:\n${log.join("\n")}`);
});

test("the worker waits for the store lock to write idle after its bundle", () => {
  const w = workerWorld([beatNamesGate]);
  const lock = path.join(homeOf(w), "locks", "store-demo.lock");
  // After the bundle's last store write another writer holds the store lock for three seconds.
  // It takes it once the worker has written the phase of bundle.after and let the lock go:
  // the worker writes nothing more before `idle`, so the file stays this writer's.
  const afterIsWritten = `for i in $(seq 100); do grep -q '"activity": "bundle after: ' ${BEAT} 2>/dev/null && [ ! -e ${lock} ] && break; sleep 0.1; done`;
  profile(w, { bundle: { after: [`${afterIsWritten}; sleep 3 > /dev/null 2>&1 & echo $! > ${lock}`] } });
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  assert.match(lkOkIn(w.env, w.env.proj, ["run", "--once"]), /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/);
  for (const id of ids) assert.equal(state(w, id), "landed");
  assert.equal(beat(w).activity, "idle", "a single try would leave the record at the bundle's last phase");
  assert.equal(git(storeDir(w.env), "log", "-1", "--format=%s").trim(), "activity(m:a): idle");
  const log = laneLog(w);
  const at = (pattern) => log.findIndex((l) => pattern.test(l));
  const [putOff, tookOver, ended] = [at(/ activity write put off: waiting for pid \d+ \(unknown command\) since unknown$/), at(/took over the stale lock store-demo\.lock of pid \d+: that pid is not running$/), at(/ lk bundle -> 0$/)];
  assert.ok(putOff !== -1 && putOff < tookOver && tookOver < ended, log.join("\n"));
  assert.equal(log.filter((l) => / activity write put off: waiting for pid /.test(l)).length, 1);
  assert.deepEqual(fs.readdirSync(path.join(homeOf(w), "locks")).filter((n) => n.startsWith("store-")), []);
});

test("a worker killed during a bundle's gate leaves a record that names the gate, and the next pass replaces it with idle", async () => {
  const w = world({
    config: (env) => ({ gate: [`echo $$ > ${path.join(env.root, "gatepid")}; while [ ! -e ${path.join(env.root, "go")} ]; do sleep 0.1; done`], run: { models: { default: "m1" } }, bundle: { min: 2 } }),
    machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } },
  });
  const ids = [review(w, "one.txt"), review(w, "two.txt")];
  const gate = `bundle gate 1/4: ${ids.join(", ")}`;
  const running = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const kill = (pid) => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  };
  const service = { LANEKIT_SERVICE_RUNNER: SERVICE, LANEKIT_SERVICE_PLATFORM: "darwin", FAKE_SERVICE_LOG: path.join(homeOf(w), "service.log"), FAKE_SERVICE_RULES: JSON.stringify([{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }]) };
  const workerStatus = () => lkIn(w.env, w.env.proj, ["worker", "status"], "a", service).stdout.split("\n");
  const pids = [];
  const worker = lkSpawn(w.env, w.env.proj, ["run"]);
  try {
    // The heartbeat that names the gate is on the store's remote and the write is over.
    await waitFor(() => git(w.env.remote, "log", "-1", "--format=%s", "main").trim() === `activity(m:a): ${gate}` && !fs.existsSync(path.join(homeOf(w), "locks", "store-demo.lock")), "the heartbeat that names the gate", 30000);
    worker.child.kill("SIGKILL");
    await worker.done;
    pids.push(JSON.parse(fs.readFileSync(path.join(homeOf(w), "runs", "demo", "a.bundle.json"), "utf8")).pid, Number(fs.readFileSync(path.join(w.env.root, "gatepid"), "utf8")));

    // The bundle outlives its worker: a pass leaves the record of a bundle that runs.
    assert.equal(running(pids[0]), true);
    lkOkIn(w.env, w.env.proj, ["run", "--once"]);
    assert.equal(beat(w).activity, gate);
    assert.match(workerStatus()[0], /^worker: working \(pid 99\)/);

    // The bundle and its gate are gone, as after a restart of the machine: the record is replaced.
    pids.forEach(kill);
    await waitFor(() => !pids.some(running), "the bundle and its gate are gone", 10000);
    assert.equal(lkOkIn(w.env, w.env.proj, ["run", "--once"]), "tick: idle");
    assert.equal(beat(w).activity, "idle");
    assert.equal(git(storeDir(w.env), "log", "-1", "--format=%s").trim(), "heartbeat(m): 1 lane(s) whose bundle is gone");
    const said = workerStatus();
    assert.match(said[0], /^worker: idle \(pid 99\)/);
    assert.match(said[1], /^a: idle/);
    assert.doesNotMatch(lkOkIn(w.env, w.lane, ["status"]), /bundle gate/);
    for (const id of ids) assert.equal(state(w, id), "review");
    // A pass after that has nothing to write.
    lkOkIn(w.env, w.env.proj, ["run", "--once"]);
    assert.equal(git(storeDir(w.env), "log", "-1", "--format=%s").trim(), "heartbeat(m): 1 lane(s) whose bundle is gone");
  } finally {
    fs.writeFileSync(path.join(w.env.root, "go"), "");
    worker.child.kill("SIGKILL");
    pids.forEach(kill);
  }
});
