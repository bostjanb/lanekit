import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ineligibility } from "../src/eligibility.mjs";
import { buildState, findDefects, keepLog } from "../src/items.mjs";
import { lk, lkOk, remoteLog, setup, storeDir } from "./helpers.mjs";

const read = (env, id) => fs.readFileSync(path.join(storeDir(env), "plans", `${id}.md`), "utf8");
const today = new Date().toISOString().slice(0, 10);

function withPlan(env) {
  lkOk(env, ["new", "plan", "--title", "Launch", "--id", "launch"]);
  return lkOk(env, ["new", "task", "--title", "work", "--plan", "launch"]);
}

test("pause, resume, done, reopen and drop move a plan and commit once each", () => {
  const env = setup();
  withPlan(env);
  assert.equal(lkOk(env, ["plan", "pause", "launch"]), "launch paused");
  assert.match(read(env, "launch"), /^state: paused$/m);
  assert.equal(remoteLog(env)[0], "plan(launch): paused");
  lkOk(env, ["plan", "resume", "launch"]);
  assert.match(read(env, "launch"), /^state: active$/m);
  lkOk(env, ["plan", "done", "launch"]);
  assert.match(read(env, "launch"), /^state: done$/m);
  lkOk(env, ["plan", "reopen", "launch"]);
  assert.match(read(env, "launch"), /^state: active$/m);
  lkOk(env, ["plan", "drop", "launch"]);
  assert.match(read(env, "launch"), /^state: dropped$/m);
  lkOk(env, ["plan", "reopen", "launch"]);
  assert.match(read(env, "launch"), /^state: active$/m);
  assert.equal(JSON.parse(lkOk(env, ["plan", "pause", "launch", "--json"])).state, "paused");
});

test("a move the state does not allow is refused and names the state", () => {
  const env = setup();
  withPlan(env);
  const r = lk(env, ["plan", "resume", "launch"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /launch is proposed; lk plan resume needs paused or waiting/);
  lkOk(env, ["plan", "drop", "launch"]);
  assert.equal(lk(env, ["plan", "pause", "launch"]).status, 1);
  assert.equal(lk(env, ["plan", "rework", "launch"]).status, 1);
  assert.equal(lk(env, ["plan", "pause", "nothing"]).status, 1);
  assert.equal(lk(env, ["plan", "pause"]).status, 1);
  const task = lkOk(env, ["new", "task", "--title", "t"]);
  assert.match(lk(env, ["plan", "pause", task]).stderr, /not a plan/);
});

test("--note is appended to the plan's log and kept by lk plan apply", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "Launch", "--id", "launch", "--body", "Intro"]);
  lkOk(env, ["plan", "rework", "launch", "--note", "needs\nmore detail"]);
  assert.match(read(env, "launch"), /^state: draft$/m);
  assert.match(read(env, "launch"), new RegExp(`Intro\\n\\n## Log\\n\\n- ${today} tester: sent back to draft: needs more detail\\n$`));
  assert.equal(remoteLog(env)[0], "plan(launch): sent back to draft: needs more detail");
  const doc = path.join(env.root, "launch.md");
  fs.writeFileSync(doc, "---\nkey: launch\ntitle: Launch\nphases: [build]\n---\n\nIntro\n\n```lanekit\ntask: a\ntitle: A task\nphase: build\nexit: done\n```\n");
  lkOk(env, ["plan", "apply", doc]);
  assert.match(read(env, "launch"), /## Log\n\n- .* sent back to draft: needs more detail\n/);
  assert.match(lkOk(env, ["plan", "apply", doc]), /no changes/);
});

test("keepLog keeps the old log only when the new body has none", () => {
  const old = "Text\n\n## Log\n\n- a\n- b\n";
  assert.equal(keepLog("New\n", old), "New\n\n## Log\n\n- a\n- b\n");
  assert.equal(keepLog("New\n\n## Log\n\n- c\n", old), "New\n\n## Log\n\n- c\n");
  assert.equal(keepLog("New\n", "Old\n"), "New\n");
});

test("the tasks of a draft, paused, done or dropped plan are not eligible", () => {
  const env = setup();
  const task = withPlan(env);
  const next = () => lkOk(env, ["next"]);
  assert.match(next(), new RegExp(task));
  for (const [verb, back] of [["pause", "resume"], ["done", "reopen"], ["drop", "reopen"], ["rework", null]]) {
    lkOk(env, ["plan", verb, "launch"]);
    assert.doesNotMatch(next(), new RegExp(task), verb);
    const r = lk(env, ["claim", task]);
    assert.equal(r.status, 2, verb);
    assert.match(r.stderr, /plan launch is /);
    if (back) lkOk(env, ["plan", back, "launch"]);
  }
  lkOk(env, ["set", "launch", "state=active"]);
  assert.match(next(), new RegExp(task));
  lkOk(env, ["claim", task]);
  lkOk(env, ["plan", "pause", "launch"]);
  assert.equal(lkOk(env, ["show", task, "--json"]).includes('"state": "claimed"'), true);
});

test("the old plan state waiting still loads and reads as paused", () => {
  const rec = (id, fm) => ({ file: `${fm.kind === "plan" ? "plans" : "items"}/${id}.md`, stem: id, dir: "x", fm: { id, title: id, created: "2026-01-01", ...fm }, body: "" });
  const state = buildState({ config: {}, counters: {}, gaps: new Map(), problems: [] }, [rec("p", { kind: "plan", state: "waiting" }), rec("DEMO-0001", { kind: "task", state: "open", plan: "p" })]);
  assert.deepEqual(ineligibility(state, state.byId.get("DEMO-0001")), ["plan p is paused"]);
});

test("lk plan new --draft makes a draft plan from free text and the dashboard lists it", () => {
  const env = setup();
  const id = lkOk(env, ["plan", "new", "--draft", "Fix the", "onboarding", "--body", "Free text\nof the idea"]);
  assert.equal(id, "fix-the-onboarding");
  const text = read(env, id);
  assert.match(text, /^state: draft$/m);
  assert.match(text, /Free text\nof the idea/);
  assert.equal(remoteLog(env)[0], `plan(${id}): new draft`);
  assert.match(lkOk(env, []), /draft {2}fix-the-onboarding {2}Fix the onboarding {2}needs planning/);
  assert.doesNotMatch(lkOk(env, []), /with nothing planned/);
});

test("lk plan new needs --draft and a title, and --body excludes --edit", () => {
  const env = setup();
  assert.equal(lk(env, ["plan", "new", "Title"]).status, 1);
  assert.equal(lk(env, ["plan", "new", "--draft"]).status, 1);
  assert.equal(lk(env, ["plan", "new", "--draft", "x", "--body", "b", "--edit"]).status, 1);
});

test("--edit takes the body from the editor", () => {
  const env = setup();
  const editor = path.join(env.root, "editor.sh");
  fs.writeFileSync(editor, '#!/bin/sh\nprintf "typed idea\\n" > "$1"\n', { mode: 0o755 });
  const prev = process.env.VISUAL;
  process.env.VISUAL = editor;
  try {
    const id = lkOk(env, ["plan", "new", "--draft", "Edited", "--edit"]);
    assert.match(read(env, id), /typed idea/);
  } finally {
    if (prev === undefined) delete process.env.VISUAL;
    else process.env.VISUAL = prev;
  }
});

const taskLine = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

test("lk plan after sequences a plan behind a plan, a phase or an item, and lk claim says what it waits for", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "First", "--id", "first", "--phases", "build,ship"]);
  const build = lkOk(env, ["new", "task", "--title", "build it", "--plan", "first", "--phase", "build"]);
  const ship = lkOk(env, ["new", "task", "--title", "ship it", "--plan", "first", "--phase", "ship"]);
  const later = withPlan(env);
  const lone = lkOk(env, ["new", "task", "--title", "on its own"]);
  assert.equal(lkOk(env, ["plan", "after", "launch"]), "launch is after nothing");
  assert.equal(lkOk(env, ["plan", "after", "launch", "add", "first:build"]), "launch is after first:build");
  assert.equal(lkOk(env, ["plan", "after", "launch", "add", lone]), `launch is after first:build, ${lone}`);
  assert.match(read(env, "launch"), new RegExp(`^after: \\[first:build, ${lone}\\]$`, "m"));
  assert.equal(remoteLog(env)[0], `plan(launch): after ${lone}`);
  assert.equal(lkOk(env, ["plan", "after", "launch"]), `first:build  first:build has 1 item left\n${lone}  ${lone} is open`);
  const refused = lk(env, ["claim", later]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, new RegExp(`plan launch is after first:build has 1 item left; plan launch is after ${lone} is open|plan launch is after first:build has 1 item left`));
  assert.doesNotMatch(lkOk(env, ["next"]), new RegExp(later));
  assert.match(lkOk(env, ["plan", "show", "launch"]), new RegExp(`\\n  after first:build has 1 item left, ${lone} is open\\n`));
  for (const id of [build, lone]) {
    lkOk(env, ["claim", id]);
    lkOk(env, ["done", id, "--landed"]);
  }
  assert.equal(lkOk(env, ["plan", "after", "launch"]), `first:build  over\n${lone}  over`);
  assert.match(lkOk(env, ["next"]), new RegExp(later));
  lkOk(env, ["plan", "after", "launch", "add", "first"]);
  assert.match(lk(env, ["claim", later]).stderr, /plan launch is after first has 1 item left/);
  lkOk(env, ["plan", "done", "first"]);
  lkOk(env, ["claim", later]);
  assert.match(taskLine(env, ship), /^state: open$/m);
  assert.equal(lkOk(env, ["plan", "after", "launch", "rm", "first"]), `launch is after first:build, ${lone}`);
  lkOk(env, ["plan", "after", "launch", "rm", "first:build"]);
  lkOk(env, ["plan", "after", "launch", "rm", lone]);
  assert.doesNotMatch(read(env, "launch"), /^after:/m);
  assert.equal(remoteLog(env)[0], `plan(launch): no longer after ${lone}`);
});

test("lk plan after refuses an unknown or malformed entry, the plan itself, a dropped one and a circle", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "First", "--id", "first", "--phases", "build"]);
  const mine = withPlan(env);
  const theirs = lkOk(env, ["new", "task", "--title", "theirs", "--plan", "first"]);
  lkOk(env, ["new", "plan", "--title", "Gone", "--id", "gone"]);
  lkOk(env, ["plan", "drop", "gone"]);
  const bad = (args, re) => {
    const r = lk(env, ["plan", "after", ...args]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, re);
  };
  bad(["launch", "add", "nope"], /after nope: unknown id/);
  bad(["launch", "add", "first:ship"], /plan first has no phase ship/);
  bad(["launch", "add", `${theirs}:build`], /is not a plan/);
  bad(["launch", "add", "first:build:x"], /is not <plan>, <plan>:<phase> or <id>/);
  bad(["launch", "add", "launch"], /is the plan itself/);
  bad(["launch", "add", mine], /is the plan itself/);
  bad(["launch", "add", "gone"], /gone is dropped/);
  bad(["launch", "rm", "first"], /launch is not after first/);
  bad(["launch", "move", "first"], /usage: lk plan after/);
  bad(["nope"], /unknown id nope/);
  lkOk(env, ["plan", "after", "launch", "add", "first"]);
  bad(["launch", "add", "first"], /already after first/);
  bad(["first", "add", "launch"], /launch is already after first; the two would wait for each other/);
  bad(["first", "add", mine], /launch is already after first/);
});

test("after: an entry that is dropped or has no tasks holds the plan, and lk plan apply keeps after", () => {
  const rec = (id, fm, dir = "items") => ({ file: `${dir}/${id}.md`, stem: id, dir, fm: { id, title: id, created: "2026-01-01", ...fm }, body: "" });
  const plan = (id, fm = {}) => rec(id, { kind: "plan", state: "active", ...fm }, "plans");
  const task = (id, fm = {}) => rec(id, { kind: "task", state: "open", ...fm });
  const state = buildState({ config: { idPrefix: "DEMO" }, counters: { DEMO: 14 }, gaps: new Map(), problems: [] }, [
    plan("empty"),
    plan("gone", { state: "dropped" }),
    plan("mixed"),
    task("DEMO-0001", { plan: "mixed", state: "landed" }),
    task("DEMO-0002", { plan: "mixed", state: "dropped" }),
    plan("a", { after: ["empty"] }),
    plan("b", { after: ["gone"] }),
    plan("c", { after: ["mixed"] }),
    plan("d", { after: ["nope"] }),
    task("DEMO-0011", { plan: "a" }),
    task("DEMO-0012", { plan: "b" }),
    task("DEMO-0013", { plan: "c" }),
    task("DEMO-0014", { plan: "d" }),
  ]);
  const why = (id) => ineligibility(state, state.byId.get(id), null);
  assert.deepEqual(why("DEMO-0011"), ["plan a is after empty has no tasks yet"]);
  assert.deepEqual(why("DEMO-0012"), ["plan b is after gone is dropped"]);
  assert.deepEqual(why("DEMO-0013"), []);
  assert.deepEqual(why("DEMO-0014"), ["plan d is after nope is unknown"]);
  assert.deepEqual(findDefects(state).map((p) => p.msg), ["plans/d.md: after nope: unknown id"]);

  const env = setup();
  lkOk(env, ["new", "plan", "--title", "First", "--id", "first"]);
  const doc = path.join(env.root, "launch.md");
  fs.writeFileSync(doc, "---\nkey: launch\ntitle: Launch\nphases: [build]\n---\n\nIntro\n\n```lanekit\ntask: a\ntitle: A task\nphase: build\nexit: done\n```\n");
  lkOk(env, ["plan", "apply", doc]);
  lkOk(env, ["plan", "after", "launch", "add", "first"]);
  fs.writeFileSync(doc, fs.readFileSync(doc, "utf8").replace("title: Launch", "title: Launch day"));
  lkOk(env, ["plan", "apply", doc]);
  assert.match(read(env, "launch"), /^title: Launch day$/m);
  assert.match(read(env, "launch"), /^after: \[first\]$/m);
});
