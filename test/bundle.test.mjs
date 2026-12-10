import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundleOrder, movedLine, readyTasks } from "../src/bundle.mjs";
import { commitIn, git, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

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

// A command that plays a colleague: the n-th time it runs it pushes the commits of rounds[n]
// straight to main, each { file, text, author }, and after the last round it does nothing.
// As a gate command it moves the work branch while the gate runs.
function meanwhile(env, rounds) {
  const dir = path.join(env.root, "meanwhile");
  fs.mkdirSync(dir);
  rounds.forEach((commits, n) => {
    const steps = commits.map(({ file, text = "x", author = "sam" }) => `mkdir -p "$(dirname ${file})" && echo '${text}' > ${file} && git add -A && GIT_AUTHOR_NAME=${author} git commit -q -m 'add ${file}'`);
    fs.writeFileSync(path.join(dir, `${n}.sh`), `${[`cd ${path.join(env.root, "work")}`, "git fetch -q origin", "git checkout -q -B meanwhile origin/main", ...steps, "git push -q origin HEAD:refs/heads/main"].join(" && ")}\n`);
  });
  fs.writeFileSync(path.join(dir, "run.sh"), `n=$(cat ${dir}/n 2>/dev/null || echo 0)\necho $((n + 1)) > ${dir}/n\nif [ -f ${dir}/$n.sh ]; then sh ${dir}/$n.sh; fi\n`);
  return `sh ${path.join(dir, "run.sh")}`;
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
const wipRefs = (w) => git(w.origin, "for-each-ref", "--format=%(refname)", "refs/wip").trim().split("\n").filter(Boolean);
const KEPT = "refs/wip/m/a/bundle-";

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

test("at bundle.maxGates the rest stays in review, and a gate that is red without any task sends nothing back", () => {
  const w = world({ config: { bundle: { maxGates: 2 } } });
  const ids = [review(w, "one.txt"), review(w, "red.txt"), review(w, "three.txt")];
  const before = tip(w, "main");
  const out = lkOkIn(w.env, w.lane, ["bundle"]).split("\n");
  assert.equal(out[0], "nothing bundled after 2 gate run(s)");
  assert.equal(out[1], `left in review ${ids[0]}: the bundle used its 2 gate run(s) (bundle.maxGates); run lk bundle again`);
  assert.deepEqual(ids.map((id) => state(w, id)), ["review", "review", "review"]);
  assert.equal(tip(w, "main"), before);

  const r = world();
  const id = review(r, "fine.txt");
  pushTo(r, "main", "red.txt", "x\n");
  const broken = tip(r, "main");
  const res = bundle(r);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /the gate fails on main, without any task of the bundle; nothing was pushed/);
  assert.equal(state(r, id), "review");
  assert.equal(tip(r, "main"), broken);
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

test("a work branch that moved during the gate is merged into the gated bundle, the incoming gate runs with the incoming files, and the bundle lands", () => {
  const w = world({
    config: (env) => ({
      gate: [`echo full >> ${path.join(env.root, "gates.log")}`, meanwhile(env, [[{ file: "deploy/a.txt" }, { file: "docs/caf\u00e9.txt", author: "kim" }]])],
      bundle: { incomingGate: [`echo incoming >> ${path.join(env.root, "gates.log")}`, `cp "$LANEKIT_INCOMING_FILES" ${path.join(env.root, "incoming.txt")}`] },
    }),
  });
  const one = review(w, "one.txt");
  const two = review(w, "two.txt");
  const before = tip(w, "main");

  const out = lkOkIn(w.env, w.lane, ["bundle"]);
  const commit = tip(w, "main^1");
  assert.equal(out, `bundle ${commit.slice(0, 7)} on main: 2 task(s) landed (${one}, ${two}) after 1 gate run(s); main moved by 2 commit(s) by kim, sam during the gate (merged, incoming gate green)`);
  assert.deepEqual([subject(w, "main"), subject(w, "main^1"), subject(w, "main^2")], [`merge main into bundle ${commit.slice(0, 7)}`, `bundle: ${one}, ${two}`, "add docs/caf\u00e9.txt"]);
  assert.equal(tip(w, "main^1^1"), before);
  for (const file of ["deploy/a.txt", "one.txt", "two.txt"]) assert.ok(files(w, "main").includes(file), file);
  for (const id of [one, two]) {
    assert.equal(state(w, id), "landed");
    assert.match(item(w, id), new RegExp(`landed commits=${before}\\.\\.${commit} — bundle ${commit.slice(0, 7)} of 2 task\\(s\\)`));
    assert.equal(has(w, `refs/heads/review/${id}`), false);
  }
  assert.deepEqual(wipRefs(w), []);
  assert.equal(fs.readFileSync(path.join(w.env.root, "gates.log"), "utf8"), "full\nincoming\n");
  assert.equal(fs.readFileSync(path.join(w.env.root, "incoming.txt"), "utf8"), "deploy/a.txt\ndocs/caf\u00e9.txt\n");
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), tip(w, "main"));
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
});

test("without bundle.incomingGate the full gate runs again after the merge, and the worker's tick line says that the work branch moved", () => {
  const worker = (gate) => world({ config: (env) => ({ run: { models: { default: "m1" } }, bundle: { min: 1 }, gate: gate(env) }), machine: { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } } });
  const w = worker((env) => [`echo full >> ${path.join(env.root, "gates.log")}`, `echo "$LANEKIT_INCOMING_FILES" >> ${path.join(env.root, "gates.log")}`, meanwhile(env, [[{ file: "deploy/a.txt" }]])]);
  const one = review(w, "one.txt");
  const line = lkOkIn(w.env, w.env.proj, ["run", "--once"]);
  assert.match(line, new RegExp(`^demo:a tick: finished \\(bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${one}\\) after 1 gate run\\(s\\); main moved by 1 commit\\(s\\) by sam during the gate \\(merged, full gate green\\)\\)$`));
  assert.equal(state(w, one), "landed");
  assert.deepEqual(files(w, "main").sort(), ["deploy/a.txt", "lanekit.json", "one.txt"]);
  const log = fs.readFileSync(path.join(w.env.root, "gates.log"), "utf8").split("\n");
  assert.deepEqual([log[0], log[1], log[2]], ["full", "", "full"]);
  assert.match(log[3], /lk-incoming-.*files$/);
  assert.equal(fs.existsSync(log[3]), false);

  const c = worker((env) => [meanwhile(env, [[{ file: "f.txt", text: "from sam" }]])]);
  const left = review(c, "f.txt", { text: "from the task\n" });
  assert.match(lkOkIn(c.env, c.env.proj, ["run", "--once"]), /^demo:a tick: error \(lk bundle: lk: main moved by 1 commit\(s\) by sam during the gate; merging it into the gated bundle conflicts in f\.txt, so nothing was pushed and no task was touched; the gated commit is kept at refs\/wip\/m\/a\/bundle-[0-9a-f]{7} on origin: land it by hand, or run lk bundle again\)$/);
  assert.equal(state(c, left), "review");
});

test("a moved work branch whose merge conflicts stops the bundle: nothing pushed, no task touched, the gated commit kept under refs/wip", () => {
  const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "f.txt", text: "from sam" }]])] }) });
  const id = review(w, "f.txt", { text: "from the task\n" });
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by sam during the gate; merging it into the gated bundle conflicts in f.txt, so nothing was pushed and no task was touched; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.equal(kept, `${KEPT}${tip(w, kept).slice(0, 7)}`);
  assert.equal(subject(w, kept), `bundle: ${id}`);
  assert.equal(subject(w, "main"), "add f.txt");
  assert.equal(state(w, id), "review");
  assert.equal(has(w, `refs/heads/review/${id}`), true);
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), tip(w, "main"));
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
});

test("a red incoming gate pushes nothing and sends no task back; the message names the kept commit", () => {
  const w = world({ config: (env) => ({ gate: ["test ! -f red.txt", meanwhile(env, [[{ file: "incoming.txt" }]])], bundle: { incomingGate: ["test ! -f incoming.txt"] } }) });
  const id = review(w, "one.txt");
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by sam during the gate; lk merged it, and the incoming gate is red with it (command failed: test ! -f incoming.txt), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before main moved; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.equal(subject(w, kept), `bundle: ${id}`);
  assert.deepEqual(files(w, kept).sort(), ["lanekit.json", "one.txt"]);
  assert.equal(subject(w, "main"), "add incoming.txt");
  assert.equal(state(w, id), "review");
  assert.doesNotMatch(item(w, id), /## Rejected/);
  assert.equal(has(w, `refs/heads/review/${id}`), true);
});

test("a work branch that moves again is merged again, up to bundle.maxPushRetries; past it the bundle stops and keeps what it gated", () => {
  const again = (bundleBlock) => {
    const w = world({ config: (env) => ({ gate: [meanwhile(env, [[{ file: "a.txt" }], [{ file: "b.txt", author: "kim" }]])], ...bundleBlock }) });
    return { w, id: review(w, "one.txt") };
  };
  for (const block of [{}, { bundle: { maxPushRetries: 2 } }]) {
    const { w, id } = again(block);
    const r = bundle(w, "--json");
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(r.stdout);
    assert.deepEqual([json.landed, json.gates, json.incomingGates], [[id], 1, 2]);
    assert.deepEqual(json.moved, [
      { refused: false, commits: 1, authors: ["sam"], files: 1, tip: tip(w, "main^1^2"), merge: tip(w, "main^1"), gate: "full" },
      { refused: false, commits: 1, authors: ["kim"], files: 1, tip: tip(w, "main^2"), merge: tip(w, "main"), gate: "full" },
    ]);
    assert.equal(json.commit, tip(w, "main^1^1"));
    assert.deepEqual(files(w, "main").sort(), ["a.txt", "b.txt", "lanekit.json", "one.txt"]);
    assert.deepEqual(wipRefs(w), []);
    assert.equal(state(w, id), "landed");
  }

  const { w, id } = again({ bundle: { maxPushRetries: 1 } });
  const r = bundle(w);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(w);
  assert.equal(r.stderr.trim(), `lk: main moved by 1 commit(s) by kim during the gate; this bundle merged main 1 time(s) and bundle.maxPushRetries is 1, so nothing was pushed and no task was touched; the gated commit is kept at ${kept} on origin: land it by hand, or run lk bundle again`);
  assert.equal(subject(w, kept), `merge main into bundle ${kept.slice(KEPT.length)}`);
  assert.deepEqual(files(w, kept).sort(), ["a.txt", "lanekit.json", "one.txt"]);
  assert.deepEqual(files(w, "main").sort(), ["a.txt", "b.txt", "lanekit.json"]);
  assert.equal(state(w, id), "review");

  const never = again({ bundle: { maxPushRetries: 0 } });
  const stopped = bundle(never.w);
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /^lk: main moved by 1 commit\(s\) by sam during the gate; this bundle merged main 0 time\(s\) and bundle\.maxPushRetries is 0, so nothing was pushed/);
  assert.equal(subject(never.w, wipRefs(never.w)[0]), `bundle: ${never.id}`);
  assert.equal(state(never.w, never.id), "review");
});

test("a push refused because the work branch moved is merged and pushed again; a push refused for another reason fails as before and keeps the gated commit", () => {
  const w = world();
  const id = review(w, "one.txt");
  const mark = path.join(w.env.root, "raced");
  const env = "unset GIT_DIR GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES";
  originHook(w, `if [ ! -f ${mark} ]; then touch ${mark}; (${env}; ${meanwhile(w.env, [[{ file: "raced.txt", author: "kim" }]])}) < /dev/null; echo 'fetch first' >&2; exit 1; fi`);
  const out = lkOkIn(w.env, w.lane, ["bundle"]);
  assert.match(out, new RegExp(`^bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${id}\\) after 1 gate run\\(s\\); push refused: main moved by 1 commit\\(s\\) by kim \\(merged, full gate green\\)$`));
  assert.deepEqual(files(w, "main").sort(), ["lanekit.json", "one.txt", "raced.txt"]);
  assert.deepEqual(wipRefs(w), []);
  assert.equal(state(w, id), "landed");

  const locked = world();
  const left = review(locked, "one.txt");
  const before = tip(locked, "main");
  originHook(locked, "echo 'main is locked' >&2; exit 1");
  const r = bundle(locked);
  assert.equal(r.status, 2);
  const [kept] = wipRefs(locked);
  const said = r.stderr.trim().split("\n");
  assert.ok(said[0].startsWith(`lk: the push of the bundle to main failed, so no task landed; the gated commit is kept at ${kept} on origin: `), said[0]);
  assert.match(r.stderr, /main is locked/);
  assert.equal(said.at(-1), "run lk bundle again");
  assert.equal(kept, `${KEPT}${tip(locked, kept).slice(0, 7)}`);
  assert.equal(subject(locked, kept), `bundle: ${left}`);
  assert.equal(tip(locked, "main"), before);
  assert.equal(state(locked, left), "review");
});

test("a gated commit that cannot be kept on origin does not stop the bundle, and a failure then says where the commit is", () => {
  const w = world();
  const id = review(w, "one.txt");
  originHook(w, "echo 'no wip here' >&2; exit 1", "refs/wip/*");
  assert.match(lkOkIn(w.env, w.lane, ["bundle"]), new RegExp(`^bundle [0-9a-f]{7} on main: 1 task\\(s\\) landed \\(${id}\\) after 1 gate run\\(s\\)$`));
  assert.equal(state(w, id), "landed");

  const closed = world();
  const left = review(closed, "one.txt");
  originHook(closed, "echo 'closed' >&2; exit 1", "refs/wip/*|refs/heads/main");
  const r = bundle(closed);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^lk: the push of the bundle to main failed, so no task landed; the gated commit [0-9a-f]{7} is only in the reflog of lane a, as writing refs\/wip\/m\/a\/bundle-[0-9a-f]{7} to origin failed \(.*pre-receive hook declined.*\): /);
  const gated = /the gated commit ([0-9a-f]{7})/.exec(r.stderr)[1];
  assert.equal(git(closed.lane, "log", "-1", "--format=%s", gated).trim(), `bundle: ${left}`);
  assert.deepEqual(wipRefs(closed), []);
  assert.equal(state(closed, left), "review");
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
