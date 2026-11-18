import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, lk, lkOk, setup, storeDir } from "./helpers.mjs";

const json = (env, args, name) => JSON.parse(lkOk(env, [...args, "--json"], name));
const commitCount = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());
const read = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

test("store init creates the layout and refuses a second time", () => {
  const env = setup({ init: false });
  lkOk(env, ["store", "init"]);
  const tree = git(env.remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n");
  assert.deepEqual(tree, ["archive/.gitkeep", "counters.json", "items/.gitkeep", "plans/.gitkeep"]);
  const again = lk(env, ["store", "init"]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /items\/ exists/);
});

test("store init seeds the gap counter from existing gap files", () => {
  const env = setup({ gaps: true, init: false });
  fs.mkdirSync(path.join(env.proj, "docs/gaps/closed"), { recursive: true });
  fs.writeFileSync(path.join(env.proj, "docs/gaps/GAP-0007.md"), "---\nid: GAP-0007\n---\n");
  fs.writeFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0009.md"), "---\nid: GAP-0009\n---\n");
  lkOk(env, ["store", "init"]);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 9 });
  assert.equal(lkOk(env, ["id", "GAP"]), "GAP-0010");
});

test("new --batch creates many items in one commit and replaces refs by ids", () => {
  const env = setup();
  const before = commitCount(env);
  const file = path.join(env.root, "batch.json");
  fs.writeFileSync(
    file,
    JSON.stringify([
      { ref: "plan", kind: "plan", title: "Demo plan", id: "demo-plan", phases: ["a", "b"] },
      { ref: "t1", kind: "task", title: "one", plan: "plan", phase: "a", paths: ["src/a/"], priority: 10 },
      { ref: "t2", kind: "task", title: "two", plan: "demo-plan", phase: "b", depends_on: ["t1"] },
      { ref: "q", kind: "question", title: "which?", waits_on: "user", depends_on: ["t2", "plan"] },
    ]),
  );
  const out = json(env, ["new", "--batch", file]);
  assert.deepEqual(out.refs, { plan: "demo-plan", t1: "DEMO-0001", t2: "DEMO-0002", q: "DEMO-0003" });
  assert.equal(commitCount(env), before + 1);
  assert.match(read(env, "DEMO-0002"), /^depends_on: \[DEMO-0001\]$/m);
  assert.match(read(env, "DEMO-0001"), /^plan: demo-plan$/m);
  assert.match(read(env, "DEMO-0003"), /^depends_on: \[DEMO-0002, demo-plan\]$/m);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 3 });
  assert.equal(lkOk(env, ["check"]), "ok");
});

test("new --batch is all or nothing when an entry is invalid", () => {
  const env = setup();
  const before = commitCount(env);
  const file = path.join(env.root, "bad.json");
  fs.writeFileSync(file, JSON.stringify([{ kind: "task", title: "fine" }, { kind: "task", title: "bad", lane: "moon" }]));
  const r = lk(env, ["new", "--batch", file]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lane moon/);
  assert.equal(commitCount(env), before);
});

test("ask --blocks then answer makes the blocked task eligible", () => {
  const env = setup();
  const task = lkOk(env, ["new", "task", "--title", "blocked work"]);
  assert.deepEqual(json(env, ["next"]).map((t) => t.id), [task]);
  const before = commitCount(env);
  const q = lkOk(env, ["ask", "--title", "Which way?", "--who", "client", "--blocks", task]);
  assert.equal(commitCount(env), before + 1);
  assert.equal(q, "DEMO-0002");
  assert.match(read(env, task), /^depends_on: \[DEMO-0002\]$/m);
  assert.deepEqual(json(env, ["next"]), []);
  lkOk(env, ["answer", q, "the", "left", "way"]);
  assert.deepEqual(json(env, ["next"]).map((t) => t.id), [task]);
  const answered = read(env, q);
  assert.match(answered, /^state: answered$/m);
  assert.doesNotMatch(answered, /waits_on/);
  assert.match(answered, /## Answer\n\nthe left way/);
});

test("inbox orders by transitive dependents and filters by --who", () => {
  const env = setup();
  const q1 = lkOk(env, ["ask", "--title", "alone", "--who", "user"]);
  const q2 = lkOk(env, ["ask", "--title", "deep", "--who", "client"]);
  const q3 = lkOk(env, ["ask", "--title", "shallow", "--who", "user"]);
  const a = lkOk(env, ["new", "task", "--title", "a", "--depends", q2]);
  const b = lkOk(env, ["new", "task", "--title", "b", "--depends", a]);
  lkOk(env, ["new", "task", "--title", "c", "--depends", `${b},${q3}`]);
  const rows = json(env, ["inbox"]);
  assert.deepEqual(rows.map((r) => [r.id, r.dependents]), [[q2, 3], [q3, 1], [q1, 0]]);
  assert.deepEqual(json(env, ["inbox", "--who", "user"]).map((r) => r.id), [q3, q1]);
});

test("inbox includes needs-input tasks", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "stuck"]);
  lkOk(env, ["claim", t]);
  lkOk(env, ["block", t, "--question", "what now?", "--who", "maja"]);
  const rows = json(env, ["inbox", "--who", "maja"]);
  assert.deepEqual(rows.map((r) => [r.id, r.state]), [[t, "needs-input"]]);
  lkOk(env, ["answer", t, "this"]);
  const text = read(env, t);
  assert.match(text, /^state: open$/m);
  assert.doesNotMatch(text, /claimed_by|waits_on/);
});

test("claim refuses an ineligible task with exit 2", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "a"]);
  const b = lkOk(env, ["new", "task", "--title", "b", "--depends", a]);
  const r = lk(env, ["claim", b]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not eligible: .*depends on unresolved DEMO-0001/);
});

test("done, release and the run record", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "work", "--body", "Intro text"]);
  lkOk(env, ["claim", t]);
  lkOk(env, ["release", t]);
  assert.doesNotMatch(read(env, t), /claimed/);
  assert.equal(lk(env, ["release", t]).status, 2);
  lkOk(env, ["claim", t, "--as", "lane1"]);
  lkOk(env, ["done", t, "--commits", "abc..def", "--result", "green", "--note", "first pass"]);
  assert.match(read(env, t), /^state: review$/m);
  assert.equal(lk(env, ["done", t]).status, 2);
  lkOk(env, ["done", t, "--landed"]);
  const text = read(env, t);
  assert.match(text, /^state: landed$/m);
  const runs = text.split("## Runs\n")[1];
  const lines = runs.trim().split("\n").filter(Boolean);
  assert.equal(text.match(/^## Runs$/gm).length, 1);
  assert.match(lines[0], /^- \d{4}-\d\d-\d\dT[\d:.]+Z tester review commits=abc\.\.def result=green — first pass$/);
  assert.match(lines[1], /^- \d{4}-\d\d-\d\dT[\d:.]+Z tester landed$/);
  assert.ok(text.includes("Intro text"));
});

test("set validates like check and refuses to change the id", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "t"]);
  lkOk(env, ["set", t, "priority=5", "paths=src/a/,src/b.ts", "stamp=big"]);
  assert.match(read(env, t), /^paths: \[src\/a\/, src\/b\.ts\]$/m);
  const bad = lk(env, ["set", t, "lane=moon"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /lane moon is not dev, server or any/);
  assert.equal(lk(env, ["set", t, "id=DEMO-0099"]).status, 1);
  assert.equal(lk(env, ["set", t, "colour=red"]).status, 1);
});

test("graph and status render plans, phases and states", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "Demo plan", "--id", "demo-plan", "--phases", "a,b"]);
  const t1 = lkOk(env, ["new", "task", "--title", "first", "--plan", "demo-plan", "--phase", "a"]);
  const t2 = lkOk(env, ["new", "task", "--title", 'second "quoted"', "--plan", "demo-plan", "--phase", "b", "--depends", t1, "--waits-on", "user"]);
  lkOk(env, ["new", "task", "--title", "loose"]);
  const graph = lkOk(env, ["graph"]);
  assert.match(graph, /^flowchart LR/);
  assert.match(graph, /DEMO_0001\["DEMO-0001 first"\]:::state_open/);
  assert.match(graph, /DEMO_0001 --> DEMO_0002/);
  assert.match(graph, /#quot;quoted#quot;/);
  const status = lkOk(env, ["status"]);
  assert.match(status, /plan demo-plan \[proposed\] Demo plan {2}░{10} 0%\n {2}a: open 1 {2}░{10} 0%\n {4}DEMO-0001 open first\n {2}b: open 1 {2}░{10} 0%\n {4}DEMO-0002 open second "quoted" {2}waits_on=user {2}needs=DEMO-0001/);
  assert.ok(status.trimEnd().endsWith("DEMO-0003 open loose"));
  assert.match(status, /\(no plan\) {2}░{10} 0%/);
  assert.ok(status.indexOf("(no plan)") > status.indexOf("plan demo-plan"));
  assert.equal(lk(env, ["status", "--plan", "nope"]).status, 1);
  assert.ok(!lkOk(env, ["status", "--plan", "demo-plan"]).includes("loose"));
  assert.ok(t2);
});

test("next respects lane, count and shows stamp and paths", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "dev", "--lane", "dev", "--stamp", "big", "--paths", "src/"]);
  lkOk(env, ["new", "task", "--title", "srv", "--lane", "server"]);
  lkOk(env, ["new", "task", "--title", "any", "--priority", "1"]);
  const text = lkOk(env, ["next", "--lane", "dev", "-n", "1"]);
  assert.equal(text, "DEMO-0003  p1  stamp=-  paths=-  any");
  const all = json(env, ["next", "--lane", "dev"]);
  assert.deepEqual(all.map((t) => t.id), ["DEMO-0003", "DEMO-0001"]);
  assert.deepEqual(all[1].paths, ["src/"]);
  assert.equal(all[1].stamp, "big");
  assert.equal(lk(env, ["next", "--lane", "moon"]).status, 1);
});

test("gap ids resolve dependencies from the project repo", () => {
  const env = setup({ gaps: true });
  fs.mkdirSync(path.join(env.proj, "docs/gaps/closed"), { recursive: true });
  fs.writeFileSync(path.join(env.proj, "docs/gaps/GAP-0001.md"), "---\nid: GAP-0001\n---\n");
  fs.writeFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0002.md"), "---\nid: GAP-0002\n---\n");
  const open = lkOk(env, ["new", "task", "--title", "on open gap", "--depends", "GAP-0001"]);
  const closed = lkOk(env, ["new", "task", "--title", "on closed gap", "--depends", "GAP-0002"]);
  assert.deepEqual(json(env, ["next"]).map((t) => t.id), [closed]);
  assert.ok(open);
});

test("end to end: init, plan, batch, next, claim, done, status, inbox, graph, check", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "Ship it", "--id", "ship"]);
  const file = path.join(env.root, "b.json");
  fs.writeFileSync(
    file,
    JSON.stringify([
      { ref: "a", kind: "task", title: "build", plan: "ship" },
      { ref: "b", kind: "task", title: "release", plan: "ship", depends_on: ["a"] },
    ]),
  );
  lkOk(env, ["new", "--batch", file]);
  const first = json(env, ["next"])[0].id;
  assert.equal(first, "DEMO-0001");
  lkOk(env, ["claim", first]);
  lkOk(env, ["done", first, "--landed"]);
  assert.deepEqual(json(env, ["next"]).map((t) => t.id), ["DEMO-0002"]);
  assert.match(lkOk(env, ["status"]), /plan ship/);
  assert.equal(lkOk(env, ["inbox"]), "inbox empty");
  assert.match(lkOk(env, ["graph"]), /flowchart LR/);
  assert.equal(lkOk(env, ["check"]), "ok");
});
