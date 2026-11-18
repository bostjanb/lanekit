import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";
import { loadProject } from "../src/config.mjs";
import { run as apply } from "../src/commands/plan-apply.mjs";
import { createStore } from "../src/store.mjs";
import { atFixedTime, git, lk, lkOk, lkOkIn, setup, storeDir } from "./helpers.mjs";

const FENCE = "```";
const BASE = `---
key: launch
title: Launch the demo
summary: First release
priority: 10
phases: [build, ship]
---

Prose here.

${FENCE}lanekit
task: reader-csv
title: Read CSV
phase: build
paths: [src/reader/]
exit: tests pass

task: report-page
title: Add the report page
phase: ship
depends: [reader-csv]
paths: [src/report/]
exit: page renders

question: vendor
title: Which vendor?
waits_on: sam
phase: ship
${FENCE}
`;

const WAVES_LEGEND = "waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another";
const commits = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());
const read = (env, rel, name = "a") => fs.readFileSync(path.join(storeDir(env, name), rel), "utf8");
const exists = (env, rel) => fs.existsSync(path.join(storeDir(env), rel));

function doc(env, text = BASE, name = "plan.md") {
  const file = path.join(env.proj, name);
  fs.writeFileSync(file, text);
  return file;
}

const lineOf = (text, marker) => text.split("\n").findIndex((l) => l.includes(marker)) + 1;

function applied(extra = (t) => t) {
  const env = setup();
  const file = doc(env, extra(BASE));
  lkOk(env, ["plan", "apply", "plan.md"]);
  return { env, file };
}

const GRAMMAR = [
  ["an unknown field", (t) => t.replace("exit: tests pass", "exit: tests pass\ncolour: red"), "colour: red", /unknown field colour/],
  ["a field that does not belong to a question", (t) => t.replace("waits_on: sam", "waits_on: sam\nlane: dev"), "lane: dev", /field lane is not valid for a question/],
  ["a duplicated field", (t) => t.replace("exit: tests pass", "exit: tests pass\ntitle: again"), "title: again", /duplicate field title/],
  ["a line that is not key: value", (t) => t.replace("exit: tests pass", "exit: tests pass\nthis is not a field"), "this is not a field", /expected "key: value"/],
  ["a stanza that starts with another key", (t) => t.replace("question: vendor", "thing: vendor"), "thing: vendor", /a stanza starts with "task:" or "question:", got "thing:"/],
  ["a handle that is not a slug", (t) => t.replace("task: reader-csv", "task: Reader CSV"), "task: Reader CSV", /expected "task: <handle>" or "task: <handle> = <id>"/],
  ["a list where a single value belongs", (t) => t.replace("phase: build", "phase: [build]"), "phase: [build]", /phase must be a single value/],
  ["an unterminated quoted string", (t) => t.replace("title: Read CSV", 'title: "Read CSV'), 'title: "Read CSV', /unterminated quoted string/],
  ["a list that is not closed", (t) => t.replace("paths: [src/reader/]", "paths: [src/reader/"), "paths: [src/reader/", /unterminated list/],
  ["a missing block", (t) => t.replaceAll(FENCE, "~~~"), "---", /no ```lanekit block/],
  ["two blocks", (t) => `${t}\n${FENCE}lanekit\ntask: other\ntitle: x\nexit: y\n${FENCE}\n`, "task: other", /only one ```lanekit block is allowed/, -1],
  ["a block that is not closed", (t) => t.replace(`phase: ship\n${FENCE}\n`, "phase: ship\n"), "```lanekit", /the lanekit block is not closed/],
  ["an unknown front matter key", (t) => t.replace("priority: 10", "priority: 10\nowner: sam"), "owner: sam", /unknown front matter key owner/],
  ["a front matter list where a single value belongs", (t) => t.replace("summary: First release", "summary: [First]"), "summary: [First]", /summary must be a single value/],
  ["a missing key", (t) => t.replace("key: launch\n", ""), "---", /key is required and must be a lowercase slug/],
  ["a key that is not a slug", (t) => t.replace("key: launch", "key: Launch It"), "key: Launch", /key is required and must be a lowercase slug/],
  ["a missing title", (t) => t.replace("title: Launch the demo\n", ""), "---", /title is required/],
  ["no front matter", (t) => t.slice(t.indexOf("Prose")), "Prose", /expected opening ---/],
];

test("plan check names file and line for every grammar error", () => {
  for (const [label, mutate, marker, pattern, shift = 0] of GRAMMAR) {
    const env = setup();
    const text = mutate(BASE);
    doc(env, text);
    const r = lk(env, ["plan", "check", "plan.md"]);
    assert.equal(r.status, 1, `${label}: ${r.stdout}`);
    const line = marker === "---" ? 1 : lineOf(text, marker) + shift;
    assert.match(r.stdout, new RegExp(`plan\\.md:${line}: [^\\n]*${pattern.source}`), label);
  }
});

test("lanekit fences inside a longer fence are ignored and other fences do not confuse the scan", () => {
  const env = setup();
  doc(env, BASE.replace(/```lanekit[^]*?\n```\n/, (m) => `\`\`\`\`md\n${m}\`\`\`\`\n`));
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no ```lanekit block/);
  doc(env, BASE.replace("Prose here.", `Prose here.\n\n${FENCE}js\nconst a = 1;\n${FENCE}`));
  assert.equal(lk(env, ["plan", "check", "plan.md"]).status, 0);
});

test("plan check ok prints the entry count", () => {
  const env = setup();
  doc(env);
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.stdout.trim(), ["ok: 3 entries, 0 warning(s)", WAVES_LEGEND, "wave 1", "  reader-csv", "wave 2", "  report-page"].join("\n"));
  const json = JSON.parse(lkOk(env, ["plan", "check", "plan.md", "--json"]));
  assert.deepEqual({ ...json, waves: undefined }, { ok: true, errors: [], warnings: [], waves: undefined });
  assert.deepEqual(json.waves.waves.map((w) => w.independent.map((t) => [t.handle, t.id])), [[["reader-csv", null]], [["report-page", null]]]);
  assert.equal(exists(env, "plans/launch.md"), false);
});

const SEMANTIC = [
  ["a duplicate handle", (t) => t.replace("question: vendor", "question: reader-csv"), "question: reader-csv", /duplicate handle reader-csv/],
  ["an unknown dependency", (t) => t.replace("depends: [reader-csv]", "depends: [reader-csv, nowhere, DEMO-0099]"), "depends:", /unknown dependency nowhere: not a handle of this plan, nor an item or gap id\n[^]*unknown dependency DEMO-0099/],
  ["a dependency cycle", (t) => t.replace("paths: [src/reader/]", "paths: [src/reader/]\ndepends: [report-page]"), "task: reader-csv", /dependency cycle: (reader-csv -> report-page -> reader-csv|report-page -> reader-csv -> report-page)/],
  ["a task without exit", (t) => t.replace("exit: page renders\n", ""), "task: report-page", /task report-page has no exit/],
  ["a phase that is not in phases", (t) => t.replace("phase: build", "phase: dream"), "phase: dream", /phase dream is not in phases of plan launch/],
  ["an entry without a title", (t) => t.replace("title: Which vendor?\n", ""), "question: vendor", /vendor has no title/],
  ["an id that is not in the store", (t) => t.replace("task: reader-csv", "task: reader-csv = DEMO-0099"), "task: reader-csv", /DEMO-0099 is not in the store/],
  ["an id of the wrong shape", (t) => t.replace("task: reader-csv", "task: reader-csv = X-1"), "task: reader-csv", /id X-1 does not match DEMO-NNNN/],
  ["an id used twice", (t) => t.replace("task: reader-csv", "task: reader-csv = DEMO-0001").replace("task: report-page", "task: report-page = DEMO-0001"), "task: report-page", /DEMO-0001 appears twice/],
  ["an invalid value that only the item rules know", (t) => t.replace("exit: tests pass", "exit: tests pass\nestimate: abc"), "estimate: abc", /estimate abc is not a positive number/],
  ["an invalid lane", (t) => t.replace("exit: tests pass", "exit: tests pass\nlane: moon"), "lane: moon", /lane moon is not dev, server or any/],
];

test("plan check refuses each semantic defect with the line of the entry or field", () => {
  for (const [label, mutate, marker, pattern] of SEMANTIC) {
    const env = setup();
    const text = mutate(BASE);
    doc(env, text);
    const r = lk(env, ["plan", "check", "plan.md"]);
    assert.equal(r.status, 1, `${label}: ${r.stdout}`);
    const line = lineOf(text, marker);
    assert.match(r.stdout, new RegExp(`plan\\.md:${line}: [^\\n]*`), label);
    assert.match(r.stdout, pattern, label);
  }
});

test("plan check refuses ids of another plan, of another kind, and dependencies on dropped items", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "other", "--title", "Other"]);
  lkOk(env, ["new", "task", "--title", "t", "--plan", "other"]);
  lkOk(env, ["ask", "--title", "q", "--who", "sam"]);
  lkOk(env, ["new", "task", "--title", "dropped"]);
  lkOk(env, ["set", "DEMO-0003", "state=dropped"]);
  const bad = BASE.replace("task: reader-csv", "task: reader-csv = DEMO-0001").replace("task: report-page", "task: report-page = DEMO-0002").replace("depends: [reader-csv]", "depends: [reader-csv, DEMO-0003]");
  doc(env, bad);
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DEMO-0001 belongs to plan other/);
  assert.match(r.stdout, /DEMO-0002 is a question, not a task/);
});

test("plan check refuses a dependency on a dropped item", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "dropped"]);
  lkOk(env, ["set", "DEMO-0001", "state=dropped"]);
  const text = BASE.replace("depends: [reader-csv]", "depends: [reader-csv, DEMO-0001]");
  doc(env, text);
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.includes(`plan.md:${lineOf(text, "depends:")}: depends on dropped DEMO-0001`), r.stdout);
});

test("plan check refuses closes of gaps that are missing or already closed", () => {
  const env = setup({ gaps: true });
  fs.mkdirSync(path.join(env.proj, "docs/gaps/closed"), { recursive: true });
  fs.writeFileSync(path.join(env.proj, "docs/gaps/GAP-0001.md"), "---\nid: GAP-0001\n---\n");
  fs.writeFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0002.md"), "---\nid: GAP-0002\n---\n");
  const text = BASE.replace("exit: tests pass", "exit: tests pass\ncloses: [GAP-0001, GAP-0002, GAP-0003]");
  doc(env, text);
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.includes(`plan.md:${lineOf(text, "closes:")}: closes GAP-0002: that gap is already closed`));
  assert.ok(r.stdout.includes(`plan.md:${lineOf(text, "closes:")}: closes GAP-0003: no such gap`));
  assert.ok(!r.stdout.includes("GAP-0001:"));
});

test("closes is not validated when the project has no gap register", () => {
  const env = setup();
  doc(env, BASE.replace("exit: tests pass", "exit: tests pass\ncloses: [GAP-0003]"));
  assert.equal(lk(env, ["plan", "check", "plan.md"]).status, 0);
});

test("plan check warns about overlapping paths without a dependency, exit 0", () => {
  const env = setup();
  const overlap = BASE.replace("paths: [src/report/]", "paths: [src/reader/parse.js]").replace("depends: [reader-csv]\n", "");
  const text = overlap;
  doc(env, text);
  const r = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(r.stdout.includes(`warning: plan.md:${lineOf(text, "task: report-page")}: tasks reader-csv and report-page have overlapping paths and no dependency between them, so they cannot run in parallel`));
  const disjoint = BASE.replace("depends: [reader-csv]\n", "");
  doc(env, disjoint);
  assert.equal(lk(env, ["plan", "check", "plan.md"]).stdout.split("\n")[0], "ok: 3 entries, 0 warning(s)");
  const ordered = BASE.replace("paths: [src/report/]", "paths: [src/reader/parse.js]");
  doc(env, ordered);
  assert.equal(lk(env, ["plan", "check", "plan.md"]).stdout.split("\n")[0], "ok: 3 entries, 0 warning(s)");
  const transitive = ordered.replace("depends: [reader-csv]", "depends: [mid]").replace("question: vendor", "task: mid\ntitle: Mid\nphase: build\ndepends: [reader-csv]\nexit: x\n\nquestion: vendor");
  doc(env, transitive);
  assert.equal(lk(env, ["plan", "check", "plan.md"]).status, 0);
  assert.doesNotMatch(lk(env, ["plan", "check", "plan.md"]).stdout, /^warning:/m);
});

test("plan apply creates the plan and items in one commit and writes the ids into the document", () => {
  const env = setup();
  const file = doc(env);
  const before = commits(env);
  const out = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.equal(commits(env), before + 1);
  assert.equal(git(env.remote, "log", "-1", "--format=%s", "main").trim(), "plan(launch): apply 3 new, 0 changed");
  assert.equal(out, ['new plan launch: "Launch the demo"', 'new task reader-csv: "Read CSV"', 'new task report-page: "Add the report page"', 'new question vendor: "Which vendor?"', "applied in one commit; wrote 3 id(s) into plan.md"].join("\n"));
  const expected = BASE.replace("task: reader-csv", "task: reader-csv = DEMO-0001").replace("task: report-page", "task: report-page = DEMO-0002").replace("question: vendor", "question: vendor = DEMO-0003");
  assert.equal(fs.readFileSync(file, "utf8"), expected);
  assert.equal(read(env, "items/DEMO-0002.md"), "---\nid: DEMO-0002\nkind: task\ntitle: Add the report page\nhandle: report-page\nstate: open\nplan: launch\nphase: ship\ndepends_on: [DEMO-0001]\npaths: [src/report/]\nexit: page renders\ncreated: " + new Date().toISOString().slice(0, 10) + "\n---\n");
  assert.equal(read(env, "plans/launch.md"), `---\nid: launch\nkind: plan\ntitle: Launch the demo\nstate: proposed\nphases: [build, ship]\npriority: 10\nsummary: First release\ncreated: ${new Date().toISOString().slice(0, 10)}\n---\n\nProse here.\n`);
  assert.doesNotMatch(read(env, "plans/launch.md"), /lanekit/);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 3 });
  assert.equal(lkOk(env, ["check"]), "ok");
});

test("applying an unchanged document is a no-op without a commit", () => {
  const { env, file } = applied();
  const text = fs.readFileSync(file, "utf8");
  const before = commits(env);
  assert.equal(lkOk(env, ["plan", "apply", "plan.md"]), "no changes");
  assert.equal(commits(env), before);
  assert.equal(fs.readFileSync(file, "utf8"), text);
});

test("--dry-run prints the change list and writes nothing", () => {
  const env = setup();
  const file = doc(env);
  const before = commits(env);
  const out = lkOk(env, ["plan", "apply", "plan.md", "--dry-run"]);
  assert.match(out, /^new plan launch: "Launch the demo"\nnew task reader-csv: "Read CSV"[^]*\ndry run: nothing written$/);
  assert.equal(commits(env), before);
  assert.equal(fs.readFileSync(file, "utf8"), BASE);
  assert.equal(exists(env, "plans/launch.md"), false);
  lkOk(env, ["plan", "apply", "plan.md"]);
  const edited = fs.readFileSync(file, "utf8").replace("title: Read CSV", "title: Read CSVs");
  fs.writeFileSync(file, edited);
  const dry = lkOk(env, ["plan", "apply", "plan.md", "--dry-run"]);
  assert.equal(dry, 'DEMO-0001 title: "Read CSV" -> "Read CSVs"\ndry run: nothing written');
  assert.match(read(env, "items/DEMO-0001.md"), /^title: Read CSV$/m);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
});

test("the document wins on its fields and every change is printed as id field: old -> new", () => {
  const { env, file } = applied();
  const edited = fs
    .readFileSync(file, "utf8")
    .replace("title: Read CSV", "title: Read CSVs")
    .replace("paths: [src/reader/]", "paths: [src/reader/, src/io/]")
    .replace("exit: page renders\n", "exit: page renders\nestimate: 3\n")
    .replace("waits_on: sam\n", "")
    .replace("summary: First release", "summary: Second release")
    .replace("Prose here.", "Other prose.");
  fs.writeFileSync(file, edited);
  const before = commits(env);
  const out = lkOk(env, ["plan", "apply", "plan.md"]).split("\n");
  assert.deepEqual(out, [
    'launch summary: "First release" -> "Second release"',
    "launch body: changed",
    'DEMO-0001 title: "Read CSV" -> "Read CSVs"',
    "DEMO-0001 paths: [src/reader/] -> [src/reader/, src/io/]",
    'DEMO-0002 estimate: (none) -> "3"',
    'DEMO-0003 waits_on: "sam" -> (none)',
    "applied in one commit",
  ]);
  assert.equal(commits(env), before + 1);
  assert.match(read(env, "items/DEMO-0001.md"), /^paths: \[src\/reader\/, src\/io\/\]$/m);
  assert.doesNotMatch(read(env, "items/DEMO-0003.md"), /waits_on/);
  assert.equal(lkOk(env, ["plan", "apply", "plan.md"]), "no changes");
});

test("apply never touches the workflow state of an existing item", () => {
  const { env, file } = applied();
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001"]);
  lkOk(env, ["claim", "DEMO-0002", "--stacked"]);
  lkOk(env, ["answer", "DEMO-0003", "Vendor A"]);
  const workflow = (id) => read(env, `items/${id}.md`).split("\n").filter((l) => /^(state|claimed_by|claimed_at|landed_at|answered_at|stacked_on):/.test(l));
  const before = [1, 2, 3].map((n) => workflow(`DEMO-000${n}`));
  assert.equal(before[0].length, 3);
  assert.ok(before[1].some((l) => l.startsWith("stacked_on")));
  assert.ok(before[2].some((l) => l.startsWith("answered_at")));
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("title: Read CSV", "title: Read CSVs").replace("title: Which vendor?", "title: Which vendor now?"));
  const out = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.doesNotMatch(out, /state|claimed|landed|answered|stacked/);
  assert.deepEqual([1, 2, 3].map((n) => workflow(`DEMO-000${n}`)), before);
  assert.match(read(env, "items/DEMO-0001.md"), /^title: Read CSVs$/m);
});

test("an item removed from the document is reported, never deleted or dropped", () => {
  const { env, file } = applied();
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001", "--landed"]);
  lkOk(env, ["new", "task", "--title", "gone", "--plan", "launch", "--phase", "ship"]);
  lkOk(env, ["set", "DEMO-0004", "state=dropped"]);
  const kept = fs.readFileSync(file, "utf8").replace(/task: report-page[^]*?\n\n/, "").replace(/task: reader-csv[^]*?\n\n/, "");
  fs.writeFileSync(file, kept);
  const files = ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004"].map((id) => read(env, `items/${id}.md`));
  const before = commits(env);
  const out = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.equal(out, ['removed from the plan: DEMO-0001 "Read CSV" (landed)', 'removed from the plan: DEMO-0002 "Add the report page" (open); to drop it run: lk set DEMO-0002 state=dropped', "no changes"].join("\n"));
  assert.equal(commits(env), before);
  assert.deepEqual(["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004"].map((id) => read(env, `items/${id}.md`)), files);
  const json = JSON.parse(lkOk(env, ["plan", "apply", "plan.md", "--json"]));
  assert.deepEqual(json.removed.map((r) => r.id), ["DEMO-0001", "DEMO-0002"]);
});

test("a handle added to an applied document gets the next id and the id is written back", () => {
  const { env, file } = applied();
  const text = fs.readFileSync(file, "utf8").replace(`phase: ship\n${FENCE}`, `phase: ship\n\ntask: extra\ntitle: Extra\nexit: done\n${FENCE}`);
  fs.writeFileSync(file, text);
  assert.match(lkOk(env, ["plan", "apply", "plan.md"]), /^new task extra: "Extra"\napplied in one commit; wrote 1 id\(s\) into plan\.md$/);
  assert.equal(fs.readFileSync(file, "utf8"), text.replace("task: extra", "task: extra = DEMO-0004"));
  assert.match(read(env, "items/DEMO-0004.md"), /^plan: launch$/m);
});

test("apply adopts a loose item and refuses to change nothing when the check fails", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "Read CSV", "--exit", "tests pass"]);
  doc(env, BASE.replace("task: reader-csv", "task: reader-csv = DEMO-0001").replace("paths: [src/reader/]\n", ""));
  const out = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.match(out, /^new plan launch: [^\n]*\nDEMO-0001 plan: \(none\) -> "launch"\nDEMO-0001 phase: \(none\) -> "build"\n/);
  const before = commits(env);
  const bad = BASE.replace("task: reader-csv", "task: reader-csv = DEMO-0001").replace("exit: page renders\n", "");
  doc(env, bad);
  const r = lk(env, ["plan", "apply", "plan.md"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /task report-page has no exit/);
  assert.equal(commits(env), before);
});

test("plan apply allocates different ids for two checkouts of the same store", () => {
  const env = setup();
  const other = path.join(env.root, "proj-b");
  fs.mkdirSync(other);
  fs.copyFileSync(path.join(env.proj, "lanekit.json"), path.join(other, "lanekit.json"));
  const a = doc(env, BASE);
  const second = BASE.replace("key: launch", "key: beta").replace("Launch the demo", "Beta");
  fs.writeFileSync(path.join(other, "beta.md"), second);
  lkOkIn(env, env.proj, ["plan", "apply", "plan.md"], "a");
  lkOkIn(env, other, ["plan", "apply", "beta.md"], "b");
  assert.deepEqual([...fs.readFileSync(a, "utf8").matchAll(/= (DEMO-\d+)/g)].map((m) => m[1]), ["DEMO-0001", "DEMO-0002", "DEMO-0003"]);
  assert.deepEqual([...fs.readFileSync(path.join(other, "beta.md"), "utf8").matchAll(/= (DEMO-\d+)/g)].map((m) => m[1]), ["DEMO-0004", "DEMO-0005", "DEMO-0006"]);
  assert.equal(read(env, "items/DEMO-0006.md", "b").includes("plan: beta"), true);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 6 });
});

test("a checkout that read the store before another one applied retries and allocates fresh ids", () => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-b"));
  store.sync();
  doc(env, BASE, "a.md");
  lkOk(env, ["plan", "apply", "a.md"]);
  const file = doc(env, BASE.replace("key: launch", "key: beta"), "b.md");
  const out = apply({ project, store, values: {}, positionals: [file] });
  assert.deepEqual(out.json.created.map((c) => c.id), ["DEMO-0004", "DEMO-0005", "DEMO-0006"]);
  assert.match(fs.readFileSync(file, "utf8"), /task: reader-csv = DEMO-0004/);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 6 });
});

test("export writes a document that applies as a no-op, with handles derived from the ids", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "alpha", "--title", "Alpha", "--phases", "build,ship", "--priority", "5", "--summary", "A plan", "--exit", "shipped", "--internal", "--body", "Some prose."]);
  lkOk(env, ["new", "task", "--title", "One", "--plan", "alpha", "--phase", "build", "--paths", "src/a/,src/b", "--stamp", "deep @ high", "--lane", "dev", "--priority", "20", "--estimate", "2.5", "--summary", "One thing", "--closes", "GAP-0001", "--exit", "tests"]);
  lkOk(env, ["new", "task", "--title", "Two: with, punctuation", "--plan", "alpha", "--phase", "ship", "--depends", "DEMO-0001"]);
  lkOk(env, ["ask", "--title", "Which?", "--who", "sam", "--blocks", "DEMO-0002"]);
  lkOk(env, ["set", "DEMO-0003", "plan=alpha", "phase=ship"]);
  lkOk(env, ["new", "task", "--title", "Outside"]);
  const out = path.join(env.proj, "alpha.md");
  lkOk(env, ["plan", "export", "alpha", "--out", out]);
  const text = fs.readFileSync(out, "utf8");
  assert.equal(
    text,
    [
      "---",
      "key: alpha",
      "title: Alpha",
      "summary: A plan",
      "priority: 5",
      "phases: [build, ship]",
      "exit: shipped",
      "internal: true",
      "---",
      "",
      "Some prose.",
      "",
      "```lanekit",
      "task: task-1 = DEMO-0001",
      "title: One",
      "phase: build",
      "lane: dev",
      "stamp: deep @ high",
      "paths: [src/a/, src/b]",
      "closes: [GAP-0001]",
      "exit: tests",
      "estimate: 2.5",
      "priority: 20",
      "summary: One thing",
      "",
      "task: task-2 = DEMO-0002",
      'title: "Two: with, punctuation"',
      "phase: ship",
      "depends: [task-1, question-3]",
      "",
      "question: question-3 = DEMO-0003",
      "title: Which?",
      "phase: ship",
      "waits_on: sam",
      "```",
      "",
    ].join("\n"),
  );
  assert.deepEqual(JSON.parse(lkOk(env, ["plan", "export", "alpha", "--json"])), { key: "alpha", document: text });
  const before = commits(env);
  const r = lk(env, ["plan", "apply", "alpha.md"]);
  assert.equal(r.stdout.trim().split("\n").at(-1), "no changes", r.stdout + r.stderr);
  assert.match(r.stdout, /warning: alpha\.md:\d+: task task-2 has no exit/);
  assert.equal(commits(env), before);
  assert.equal(lk(env, ["plan", "export", "nope"]).status, 1);
});

test("export of an empty plan and one without a body round-trips", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "empty", "--title", "Empty"]);
  const out = path.join(env.proj, "empty.md");
  lkOk(env, ["plan", "export", "empty", "--out", out]);
  assert.equal(fs.readFileSync(out, "utf8"), "---\nkey: empty\ntitle: Empty\n---\n\n```lanekit\n```\n");
  const before = commits(env);
  assert.equal(lkOk(env, ["plan", "apply", "empty.md"]), "no changes");
  assert.equal(commits(env), before);
});

test("plan show prints a bar, percent and forecast per phase with state, holder and what each item waits on", () => {
  const { env } = applied();
  lkOk(env, ["claim", "DEMO-0001"]);
  const text = lkOk(env, ["plan", "show", "launch"]);
  assert.equal(
    text,
    [
      "plan launch [proposed] Launch the demo  ▓▓▓▓▓░░░░░ 0%  no forecast yet",
      "  build  ▓▓▓▓▓▓▓▓▓▓ 0%  no forecast yet",
      "    DEMO-0001 claimed (tester)  Read CSV",
      "  ship  ░░░░░░░░░░ 0%  no forecast yet",
      "    DEMO-0002 open  Add the report page  waits on DEMO-0001",
      "    DEMO-0003 open  Which vendor?  waits on sam",
      WAVES_LEGEND,
      "wave 1",
      "  DEMO-0001",
      "wave 2",
      "  DEMO-0002",
    ].join("\n"),
  );
});

test("plan show --format md is a document and --json carries the structure", () => {
  const { env } = applied();
  lkOk(env, ["claim", "DEMO-0001", "--as", "laptop:a"]);
  lkOk(env, ["done", "DEMO-0001", "--landed"]);
  const md = lkOk(env, ["plan", "show", "launch", "--format", "md"]);
  assert.equal(
    md,
    ["# Launch the demo (launch)", "", "proposed, 50%. Forecast: no forecast yet.", "", "## build", "", "`██████████` 100%. Forecast: nothing remaining.", "", "- DEMO-0001 landed  Read CSV", "", "## ship", "", "`░░░░░░░░░░` 0%. Forecast: no forecast yet.", "", "- DEMO-0002 open  Add the report page", "- DEMO-0003 open  Which vendor?  waits on sam", "", "## Waves", "", "- Wave 1: DEMO-0002", "", "The tasks of one wave can run in parallel; a -> b share paths and run one after another."].join("\n"),
  );
  const json = JSON.parse(lkOk(env, ["plan", "show", "launch", "--json"]));
  assert.deepEqual(json.phases.map((p) => [p.phase, p.percent]), [["build", 100], ["ship", 0]]);
  assert.deepEqual(json.phases[1].items.map((i) => [i.id, i.waitsOn]), [["DEMO-0002", []], ["DEMO-0003", ["sam"]]]);
  assert.equal(lk(env, ["plan", "show", "launch", "--format", "html"]).status, 1);
  assert.equal(lk(env, ["plan", "show", "nope"]).status, 1);
});

const items = (env) => fs.readdirSync(path.join(storeDir(env), "items")).filter((n) => n.endsWith(".md")).sort();

test("a failed write of the document after the push leaves no duplicates: the mapping is printed and apply again links by handle", () => {
  const env = setup();
  const file = doc(env);
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  const rename = mock.method(fs, "renameSync", () => {
    throw new Error("disk full");
  });
  let out;
  try {
    out = apply({ project, store, values: {}, positionals: [file] });
  } finally {
    rename.mock.restore();
  }
  assert.equal(out.exit, 1);
  assert.match(out.text, /applied in one commit, but could not update .*plan\.md: disk full\n {2}reader-csv = DEMO-0001\n {2}report-page = DEMO-0002\n {2}vendor = DEMO-0003\nthe rewritten document is .*plan\.md\.lanekit-tmp/);
  assert.equal(fs.readFileSync(file, "utf8"), BASE);
  assert.match(fs.readFileSync(`${file}.lanekit-tmp`, "utf8"), /task: reader-csv = DEMO-0001/);
  const before = commits(env);
  assert.equal(items(env).length, 3);
  const again = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.equal(again, ["linked reader-csv to DEMO-0001 by its recorded handle", "linked report-page to DEMO-0002 by its recorded handle", "linked vendor to DEMO-0003 by its recorded handle", "no store changes; wrote 3 id(s) into plan.md"].join("\n"));
  assert.equal(commits(env), before);
  assert.equal(items(env).length, 3);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 3 });
  assert.match(fs.readFileSync(file, "utf8"), /task: report-page = DEMO-0002/);
  assert.equal(lkOk(env, ["plan", "apply", "plan.md"]), "no changes");
});

test("a failed write of the temporary document stops apply before anything is pushed", () => {
  const env = setup();
  const file = doc(env);
  fs.mkdirSync(`${file}.lanekit-tmp`);
  const before = commits(env);
  const r = lk(env, ["plan", "apply", "plan.md"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot write .*plan\.md\.lanekit-tmp, nothing was applied/);
  assert.equal(commits(env), before);
  assert.equal(fs.readFileSync(file, "utf8"), BASE);
  assert.equal(exists(env, "plans/launch.md"), false);
});

test("the recorded handle is written for new items only and lk check validates it", () => {
  const { env } = applied();
  assert.match(read(env, "items/DEMO-0001.md"), /^handle: reader-csv$/m);
  const dup = lk(env, ["set", "DEMO-0002", "handle=reader-csv"]);
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /handle reader-csv is used twice in plan launch: items\/DEMO-0001\.md, items\/DEMO-0002\.md/);
  assert.equal(lk(env, ["set", "DEMO-0002", "handle=Not A Slug"]).status, 1);
});

test("apply keeps a dependency that is not part of the document, lists it as kept, and --drop-dependency removes it", () => {
  const { env } = applied();
  const q = lkOk(env, ["ask", "--title", "Is it safe?", "--who", "sam", "--blocks", "DEMO-0002"]);
  assert.equal(q, "DEMO-0004");
  assert.match(read(env, "items/DEMO-0002.md"), /^depends_on: \[DEMO-0001, DEMO-0004\]$/m);
  const before = commits(env);
  const out = lkOk(env, ["plan", "apply", "plan.md"]);
  assert.equal(out, "kept: DEMO-0002 depends on DEMO-0004, which is not part of the document; --drop-dependency DEMO-0004 removes it\nno changes");
  assert.equal(commits(env), before);
  assert.match(read(env, "items/DEMO-0002.md"), /^depends_on: \[DEMO-0001, DEMO-0004\]$/m);
  const json = JSON.parse(lkOk(env, ["plan", "apply", "plan.md", "--json"]));
  assert.deepEqual(json.kept, [{ id: "DEMO-0002", depends_on: "DEMO-0004" }]);
  assert.match(lkOk(env, ["plan", "apply", "plan.md", "--dry-run"]), /^kept: DEMO-0002 depends on DEMO-0004/m);
  const dropped = lkOk(env, ["plan", "apply", "plan.md", "--drop-dependency", "DEMO-0004"]);
  assert.equal(dropped, "DEMO-0002 depends_on: [DEMO-0001, DEMO-0004] -> [DEMO-0001]\napplied in one commit");
  assert.match(read(env, "items/DEMO-0002.md"), /^depends_on: \[DEMO-0001\]$/m);
  assert.equal(lkOk(env, ["plan", "apply", "plan.md"]), "no changes");
});

test("--drop-dependency conflicts with a depends entry and warns when it matches nothing", () => {
  const { env } = applied();
  const r = lk(env, ["plan", "apply", "plan.md", "--drop-dependency", "DEMO-0001"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /report-page lists DEMO-0001 in depends, and --drop-dependency DEMO-0001 was given/);
  const w = lkOk(env, ["plan", "apply", "plan.md", "--drop-dependency", "DEMO-0009"]);
  assert.match(w, /warning: .*--drop-dependency DEMO-0009: no item of the document depends on it outside the document/);
});

test("a dependency on an item of the document that the document no longer lists is still removed", () => {
  const { env, file } = applied();
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("depends: [reader-csv]\n", ""));
  assert.match(lkOk(env, ["plan", "apply", "plan.md"]), /^DEMO-0002 depends_on: \[DEMO-0001\] -> \(none\)/);
  assert.doesNotMatch(read(env, "items/DEMO-0002.md"), /depends_on/);
});

test("plan documents carry role, tier and effort; a missing tier warns only when the project configures agent", () => {
  const env = setup();
  const text = BASE.replace("paths: [src/reader/]", "role: build\ntier: deep\neffort: high\npaths: [src/reader/]");
  doc(env, text);
  const plain = lkOk(env, ["plan", "check", "plan.md"]);
  assert.doesNotMatch(plain, /no tier/);
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, agent: { models: { deep: "m" } } }));
  const out = lkOk(env, ["plan", "check", "plan.md"]);
  assert.match(out, new RegExp(`^warning: plan\\.md:${lineOf(text, "task: report-page")}: task report-page has no tier$`, "m"));
  assert.doesNotMatch(out, /task reader-csv has no tier/);
  assert.equal(lk(env, ["plan", "check", "plan.md"]).status, 0);
  lkOk(env, ["plan", "apply", "plan.md"]);
  const fm = JSON.parse(lkOk(env, ["show", "DEMO-0001", "--json"])).frontmatter;
  assert.deepEqual([fm.role, fm.tier, fm.effort], ["build", "deep", "high"]);
  assert.match(lkOk(env, ["plan", "export", "launch"]), /task: task-1 = DEMO-0001\ntitle: Read CSV\nphase: build\nrole: build\ntier: deep\neffort: high\npaths/);
});
