import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { briefModel, DROP_ORDER, planSections } from "../src/brief.mjs";
import { buildState } from "../src/items.mjs";
import { rec } from "./fixtures.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

const FENCE = "```";
const PLAN = `---
key: launch
title: Launch the demo
summary: First release
exit: demo is public
phases: [build, ship]
---

## Overview

General words nobody needs in a brief.

## reader-csv details

Use the streaming parser.

### Edge cases

Empty files are valid.

## Ship notes

Release on Friday.

${FENCE}lanekit
task: reader-csv
title: Read CSV
phase: build
tier: standard
role: build
effort: high
paths: [src/reader/]
exit: tests pass

task: report-page
title: Add the report page
phase: ship
depends: [reader-csv]
paths: [src/report/]
exit: page renders

task: sibling
title: Another build task
phase: build
exit: done
${FENCE}
`;

function world({ gaps = false, rules = null } = {}) {
  const env = setup({ gaps });
  fs.writeFileSync(path.join(env.proj, "plan.md"), PLAN);
  if (rules) {
    fs.mkdirSync(path.join(env.proj, "docs"), { recursive: true });
    fs.writeFileSync(path.join(env.proj, "docs", "rules.md"), rules);
  }
  const extra = { ...(rules ? { agent: { rules: "docs/rules.md" } } : {}) };
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, integrationBranch: "main", ...extra }));
  lkOk(env, ["plan", "apply", "plan.md"]);
  return env;
}

const brief = (env, id, ...args) => lkOk(env, ["brief", id, ...args]);

test("the brief of an open task lists the sections in the documented order", () => {
  const env = world({ gaps: true, rules: "Never push.\nAlways test.\n" });
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001", "--landed", "--result", "reader done"]);
  fs.mkdirSync(path.join(env.proj, "src", "report"), { recursive: true });
  lkOk(env, ["gap", "new", "--sev", "blocking", "--surface", "src/report/", "--title", "The report ignores empty rows. More text.", "--safe", "Everything except empty rows"]);
  const q = lkOk(env, ["ask", "--title", "Which footer?", "--who", "sam", "--blocks", "DEMO-0002"]);
  lkOk(env, ["answer", q, "Use the short footer"]);
  lkOk(env, ["ask", "--title", "Is the page public?", "--who", "sam", "--blocks", "DEMO-0002"]);
  const text = brief(env, "DEMO-0002");
  const at = (s) => text.indexOf(s);
  const order = ["# DEMO-0002: Add the report page", "## Where to start", "## Plan context", "## Plan text for this task", "## Dependencies", "## Questions", "## Gaps", "## Rules for agents"];
  assert.deepEqual(order.map(at).every((n) => n >= 0), true, text);
  assert.deepEqual(order.map(at), [...order.map(at)].sort((a, b) => a - b));
  assert.match(text, /Exit criterion: page renders/);
  assert.match(text, /Paths: src\/report\//);
  assert.match(text, /Cut from: origin\/main/);
  assert.match(text, /Plan launch: Launch the demo\nFirst release\nPlan exit: demo is public\nPhase: ship \(2 of 2\)/);
  assert.match(text, /- DEMO-0001 landed: Read CSV — reader done/);
  assert.match(text, /- DEMO-0004 answered: Which footer\? — answer: Use the short footer/);
  assert.match(text, /- DEMO-0005 open, waits on sam: Is the page public\?/);
  assert.match(text, /- GAP-0001 \[blocking\] The report ignores empty rows\.\n {2}Safe to do anyway: Everything except empty rows/);
  assert.match(text, /## Rules for agents\n\nNever push\.\nAlways test\.$/);
  assert.match(text, /## Ship notes\n\nRelease on Friday\./);
  assert.doesNotMatch(text, /Overview|General words|streaming parser/);
});

test("only the plan text whose heading mentions the handle, id or phase is included, with its subsections", () => {
  const env = world();
  const text = brief(env, "DEMO-0001");
  assert.match(text, /## Plan text for this task\n\n## reader-csv details\n\nUse the streaming parser\.\n\n### Edge cases\n\nEmpty files are valid\./);
  assert.doesNotMatch(text, /Overview|Ship notes/);
  const body = "## Build notes\n\nA\n\n## DEMO-0007 notes\n\nB\n\n## Other\n\nC\n\n```\n## reader-csv inside a fence\n```\n";
  assert.deepEqual(planSections(body, ["reader-csv", "DEMO-0007", "build"]), ["## Build notes\n\nA", "## DEMO-0007 notes\n\nB"]);
  assert.deepEqual(planSections("## Build\n\ntext\n\n### Build details\n\nmore\n\n## Later\n", ["build"]), ["## Build\n\ntext\n\n### Build details\n\nmore"]);
  assert.deepEqual(planSections(body, ["reader-csv-two"]), []);
  assert.deepEqual(planSections(body, [undefined]), []);
});

test("the plan context names the phase and lists only the tasks of that phase", () => {
  const env = world();
  const text = brief(env, "DEMO-0001");
  assert.match(text, /Phase: build \(1 of 2\)\n- DEMO-0003 open: Another build task\n/);
  assert.doesNotMatch(text.split("## Plan text")[0], /DEMO-0002/);
});

test("dependents are listed, and the stamp fields show", () => {
  const env = world();
  const text = brief(env, "DEMO-0001");
  assert.match(text, /## Waiting on this task\n\n- DEMO-0002 open: Add the report page/);
  assert.match(text, /Stamp: role build, tier standard, effort high/);
});

test("a task with a stacked base starts from the review branch of the base", () => {
  const env = world();
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001"]);
  assert.match(brief(env, "DEMO-0002"), /Cut from: origin\/main\nIts open dependencies are in review; with --stacked cut from origin\/review\/DEMO-0001\./);
  lkOk(env, ["claim", "DEMO-0002", "--stacked"]);
  assert.match(brief(env, "DEMO-0002"), /Cut from: origin\/review\/DEMO-0001 \(stacked on DEMO-0001\)/);
});

function state(records) {
  return buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, records);
}
const task = (id, fm = {}, body = "") => ({ ...rec(id, { kind: "task", title: id, state: "open", exit: "x", ...fm }), body });

function big() {
  const records = [
    rec("p", { kind: "plan", title: "Plan", state: "active", phases: ["a"], summary: "S", exit: "E" }, "plans"),
    task("DEMO-0001", { plan: "p", phase: "a", depends_on: ["DEMO-0002", "DEMO-0003"] }, "Task text.\n\n## Runs\n\n- 2026-01-01T00:00:00.000Z m:a review result=ignored\n"),
    task("DEMO-0002", { state: "landed" }, "\n## Runs\n\n- 2026-01-01T00:00:00.000Z m:a landed commits=a..b result=" + "long ".repeat(80) + "\n"),
    rec("DEMO-0003", { kind: "question", title: "Q", state: "open", waits_on: "sam" }),
    task("DEMO-0004", { depends_on: ["DEMO-0001"] }),
    ...Array.from({ length: 5 }, (_, i) => task(`DEMO-01${i}0`, { plan: "p", phase: "a" })),
    task("DEMO-0200", { plan: "p", phase: "a", state: "dropped", title: "A dropped sibling" }),
  ];
  records[0].body = "## DEMO-0001 and a\n\n" + "plan text ".repeat(120) + "\n";
  return state(records);
}
const ctx = (s, extra = {}) => ({ state: s, project: { landBranch: "main", root: "/nonexistent", gaps: null }, lane: null, ...extra });

test("over budget, sections are dropped in the documented order, never the task, exit or rules, and the last line says what and how to see it", () => {
  const rules = fs.mkdtempSync(path.join(os.tmpdir(), "lk-rules-"));
  fs.writeFileSync(path.join(rules, "r.md"), "Rule one.\n");
  const c = ctx(big(), { project: { landBranch: "main", root: rules, gaps: null, agent: { rules: "r.md", tiers: ["a"], efforts: ["b"], models: {} } } });
  const full = briefModel(c, "DEMO-0001", { budget: 100000 });
  assert.deepEqual(full.dropped, []);
  assert.deepEqual(full.sections.map((s) => s.key), ["task", "start", "plan", "plan-body", "dependencies", "dependents", "questions", "rules"]);
  const seen = [];
  for (let budget = full.chars; budget > 0; budget -= 50) {
    const m = briefModel(c, "DEMO-0001", { budget });
    assert.deepEqual(m.dropped, DROP_ORDER.filter((k) => full.sections.some((s) => s.key === k)).slice(0, m.dropped.length));
    for (const key of ["task", "rules"]) assert.ok(m.sections.some((s) => s.key === key), `${key} kept at ${budget}`);
    assert.match(m.text, /Exit criterion: x/);
    if (m.dropped.length) {
      const last = m.text.trimEnd().split("\n").at(-1);
      assert.match(last, new RegExp(`^Dropped to fit ${budget} characters: ${m.dropped.join(", ")}\\. To see them: lk brief DEMO-0001 --budget \\d+`));
      seen.push(m.dropped.length);
    } else assert.ok(m.chars <= budget);
  }
  assert.ok(seen.includes(1) && seen.includes(4), "every step of the drop order was exercised");
  const tiny = briefModel(c, "DEMO-0001", { budget: 1 });
  assert.deepEqual(tiny.sections.map((s) => s.key), ["task", "start", "rules"]);
  assert.match(tiny.text, /Over budget: the task, its exit criterion and the rules are never dropped\.\n$/);
});

test("a dependency's recorded result line is its built entries, else its run result, clipped", () => {
  const stored = task("DEMO-0002", { state: "landed" }, "\n## Result\n\nbuilt: one\nbuilt: two\nbuilt: three\nbuilt: four\n");
  const s = state([...big().records.filter((r) => r.stem !== "DEMO-0002"), stored]);
  assert.match(briefModel(ctx(s), "DEMO-0001").text, /- DEMO-0002 landed: DEMO-0002 — one; two; three\n/);
  const text = briefModel(ctx(big()), "DEMO-0001").text;
  assert.match(text, /- DEMO-0002 landed: DEMO-0002 — long long.*…\n/);
  assert.doesNotMatch(text, /ignored/);
});

test("the review brief leads with the attack list and names the review branch and range", () => {
  const env = world();
  lkOk(env, ["claim", "DEMO-0001"]);
  fs.writeFileSync(path.join(env.proj, "r.txt"), "built: the reader\nchecks: unit: 3/4\nproven: guard -> broke it\nattack: the empty file\nattack: the BOM\nunverified: big files\nquestions: Keep it?\ngaps: GAP-0009\n");
  lkOk(env, ["done", "DEMO-0001", "--commits", "abc..def", "--result-file", "r.txt"]);
  const text = brief(env, "DEMO-0001");
  assert.match(text, /## Where to look\n\nReview branch: origin\/review\/DEMO-0001; commits abc\.\.def\n/);
  assert.match(text, /## Result of the builder\n\nAttack first:\n- the empty file\n- the BOM\nUnverified:\n- big files\nBuilt:\n- the reader\nChecks:\n- unit 3\/4 \(red\)\nProven:\n- guard -> broke it\nQuestions:\n- DEMO-0004 open: Keep it\?\nGaps:\n- GAP-0009/);
  assert.ok(text.indexOf("## Where to look") < text.indexOf("## Result of the builder"));
  assert.doesNotMatch(text, /## Where to start/);
  lkOk(env, ["claim", "DEMO-0003"]);
  lkOk(env, ["done", "DEMO-0003", "--result", "plain"]);
  assert.match(brief(env, "DEMO-0003"), /No structured result\. Run line: plain/);
});

test("json format and --json carry the sections, the dropped list and the size; offline works", () => {
  const env = world();
  const out = JSON.parse(lkOk(env, ["brief", "DEMO-0001", "--format", "json"]));
  assert.deepEqual(Object.keys(out).slice(0, 5), ["id", "state", "review", "budget", "chars"]);
  assert.equal(out.budget, 8000);
  assert.equal(out.task.tier, "standard");
  assert.deepEqual(out.sections.map((s) => s.key).slice(0, 2), ["task", "start"]);
  assert.equal(out.chars, out.text.length);
  assert.deepEqual(JSON.parse(lkOk(env, ["brief", "DEMO-0001", "--json"])), out);
  assert.equal(lkOk(env, ["brief", "DEMO-0001", "--offline"]), out.text.trimEnd());
});

test("brief refuses what it cannot brief and a missing rules file", () => {
  const env = world();
  const err = (args) => lk(env, ["brief", ...args]);
  assert.match(err(["DEMO-0099"]).stderr, /unknown id DEMO-0099/);
  assert.match(err(["launch"]).stderr, /launch is a plan; lk brief is for tasks/);
  assert.match(err(["DEMO-0001", "--budget", "0"]).stderr, /--budget must be a positive integer/);
  assert.match(err(["DEMO-0001", "--budget", "many"]).stderr, /--budget must be a positive integer/);
  assert.match(err(["DEMO-0001", "--format", "html"]).stderr, /--format must be md or json/);
  assert.equal(err([]).status, 1);
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, agent: { rules: "docs/missing.md" } }));
  assert.match(err(["DEMO-0001"]).stderr, /agent\.rules: cannot read docs\/missing\.md/);
});

test("a dropped sibling is not listed, and a task without paths overlaps no gap", () => {
  assert.doesNotMatch(briefModel(ctx(big()), "DEMO-0001").text, /A dropped sibling/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-gap-"));
  fs.mkdirSync(path.join(dir, "docs", "gaps"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "gaps", "GAP-0001.md"), "---\nid: GAP-0001\nsev: watch\nsurface: [src/a/]\nverified: 2026-01-01\n---\n\n## Gap\n\nSomething. More.\n\n## Safe to do anyway\n\nAll else\n\n## Closed by\n\nA fix\n");
  const project = { landBranch: "main", root: dir, gaps: { dir: "docs/gaps", prefix: "GAP", severities: ["watch"], blocking: [], limits: {}, staleDays: 60, tags: null } };
  const withPaths = state([task("DEMO-0001", { paths: ["src/a/x.ts"] }), task("DEMO-0002")]);
  assert.match(briefModel({ state: withPaths, project, lane: null }, "DEMO-0001").text, /- GAP-0001 \[watch\] Something\.\n {2}Safe to do anyway: All else/);
  assert.doesNotMatch(briefModel({ state: withPaths, project, lane: null }, "DEMO-0002").text, /GAP-0001/);
});
