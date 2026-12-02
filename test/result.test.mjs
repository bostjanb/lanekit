import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { canonical, parseResult, readStored, refuseRed } from "../src/result.mjs";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const GOOD = `built: Parsed the file
built: [Wrote the report, "Added, a flag"]
checks: unit: 12/12
checks: lint: 1/1
proven: guard A -> removed the check and saw test x fail
gaps: GAP-0004
questions: Which vendor?
blocks: DEMO-0002
waits_on: sam
questions: Is the limit 5 or 10?
attack: the empty-file path
unverified: behaviour under load
`;

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const commits = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());

function claimed(extra = []) {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "work"]);
  lkOk(env, ["new", "task", "--title", "other"]);
  lkOk(env, ["claim", "DEMO-0001"]);
  const file = path.join(env.proj, "result.txt");
  return { env, file, write: (t) => fs.writeFileSync(file, t), ...extra };
}

test("a result file parses into sections, entries, check counts and question modifiers", () => {
  const { issues, result } = parseResult(GOOD, "r.txt");
  assert.deepEqual(issues, []);
  assert.deepEqual(result.built, ["Parsed the file", "Wrote the report", "Added, a flag"]);
  assert.deepEqual(result.checks, [{ name: "unit", passed: 12, total: 12 }, { name: "lint", passed: 1, total: 1 }]);
  assert.deepEqual(result.gaps, ["GAP-0004"]);
  assert.deepEqual(result.questions, [{ text: "Which vendor?", blocks: "DEMO-0002", waits_on: "sam" }, { text: "Is the limit 5 or 10?" }]);
  assert.deepEqual([result.attack, result.unverified], [["the empty-file path"], ["behaviour under load"]]);
});

const BAD = [
  ["a verdict outside pass, fix, block", "verdict: maybe", /r\.txt:1: verdict "maybe" is not one of pass, fix, block/],
  ["a second verdict", "verdict: pass\nverdict: fix", /r\.txt:2: duplicate verdict/],
  ["a check that does not parse", "checks: unit 3 of 4", /r\.txt:1: checks entry "unit 3 of 4" is not "<name>: <passed>\/<total>"/],
  ["a check that passes more than its total", "checks: unit: 5/4", /passes more than its total/],
  ["an unterminated checks list", "checks: [unit: 3/4", /r\.txt:1: /],
  ["an unterminated verdict list", "verdict: [pass", /r\.txt:1: /],
  ["an unterminated questions quote", "questions: \"why", /r\.txt:1: /],
  ["an unterminated blocks list", "questions: a\nblocks: [DEMO-0002", /r\.txt:2: /],
  ["an empty entry", "built: [a, \"\"]", /empty entry in built/],
  ["a gap that is not an id", "gaps: soon", /gaps entry "soon" is not a gap id/],
  ["blocks with no question above", "built: x\nblocks: DEMO-0002", /r\.txt:2: blocks belongs directly after one questions entry/],
  ["blocks after a list of questions", "questions: [a, b]\nblocks: DEMO-0002", /blocks belongs directly after one questions entry/],
  ["blocks twice", "questions: a\nblocks: DEMO-0002\nblocks: DEMO-0003", /r\.txt:3: duplicate blocks/],
  ["no entries at all", "\n\n", /the result has no entries/],
];
for (const [name, text, re] of BAD) {
  test(`a result file with ${name} is an error naming file and line`, () => {
    const { issues } = parseResult(text, "r.txt");
    assert.ok(issues.some((i) => re.test(i)), issues.join("\n"));
  });
}

test("done --result-file stores the result under ## Result in canonical form and shows it", () => {
  const { env, write } = claimed();
  write(GOOD);
  const out = lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.match(out, /^DEMO-0001 -> review\nquestion DEMO-0003 created\nquestion DEMO-0004 created$/);
  const text = item(env, "DEMO-0001");
  assert.match(text, /\n## Result\n\nbuilt: Parsed the file\nbuilt: Wrote the report\nbuilt: Added, a flag\nchecks: unit: 12\/12\nchecks: lint: 1\/1\nproven: guard A -> removed the check and saw test x fail\ngaps: GAP-0004\nquestions: DEMO-0003 Which vendor\?\nquestions: DEMO-0004 Is the limit 5 or 10\?\nattack: the empty-file path\nunverified: behaviour under load\n\n## Runs\n\n- .* tester review result=3 built, checks 13\/13\n$/);
  assert.doesNotMatch(text, /result_red/);
  const shown = JSON.parse(lkOk(env, ["show", "DEMO-0001", "--json"]));
  assert.deepEqual(shown.result.questions, [{ id: "DEMO-0003", text: "Which vendor?" }, { id: "DEMO-0004", text: "Is the limit 5 or 10?" }]);
  assert.deepEqual(shown.result.checks[0], { name: "unit", passed: 12, total: 12 });
  assert.equal(canonical(shown.result, []).includes("questions:"), true);
  assert.equal(readStored("no result here\n"), null);
});

test("each question becomes an open item in the same store commit; blocks adds a dependency, the default waits_on is the machine user", () => {
  const { env, write } = claimed();
  write(GOOD);
  const before = commits(env);
  lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.equal(commits(env), before + 1);
  assert.match(item(env, "DEMO-0003"), /^kind: question\ntitle: Which vendor\?\nstate: open\nwaits_on: sam$/m);
  assert.match(item(env, "DEMO-0004"), /^waits_on: user$/m);
  assert.match(item(env, "DEMO-0002"), /^depends_on: \[DEMO-0003\]$/m);
  assert.doesNotMatch(item(env, "DEMO-0001"), /depends_on/);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 4 });
  assert.equal(lkOk(env, ["check"]), "ok");
});

test("lines outside the grammar are kept as notes with a warning, with verdict and findings", () => {
  const text = "verdict: fix\nfindings: [a.txt:3 off by one, b.txt missing test]\nbuilt: x\nThe review found two problems.\ncolour: red\n";
  const { issues, warnings, result } = parseResult(text, "r.txt");
  assert.deepEqual(issues, []);
  assert.equal(result.verdict, "fix");
  assert.deepEqual(result.findings, ["a.txt:3 off by one", "b.txt missing test"]);
  assert.deepEqual(result.notes, ["The review found two problems.", "colour: red"]);
  assert.match(warnings[0], /2 line\(s\) outside the result grammar kept as notes$/);
  const stored = readStored(`## Result\n\n${canonical(result)}\n`);
  assert.equal(stored.verdict, "fix");
  assert.deepEqual(stored.notes, result.notes);
  assert.deepEqual(stored.findings, result.findings);
});

test("a result of only free text is notes; a bad checks line is still an error", () => {
  const free = parseResult("Looks fine to me.\n", "r.txt");
  assert.deepEqual(free.issues, []);
  assert.deepEqual(free.result.notes, ["Looks fine to me."]);
  assert.ok(parseResult("Looks fine.\nchecks: all green", "r.txt").issues.length > 0);
});

test("notes are cut at 4000 characters with a warning", () => {
  const text = Array.from({ length: 100 }, (_, i) => `free text line ${i} ${"x".repeat(50)}`).join("\n");
  const { issues, warnings, result } = parseResult(text, "r.txt");
  assert.deepEqual(issues, []);
  const used = result.notes.reduce((t, n) => t + n.length + 1, 0);
  assert.ok(used <= 4001 && used > 3900, String(used));
  assert.match(warnings[0], /cut to 4000 characters/);
});

test("lk done stores notes and verdict, warns, and brief and results show the verdict", () => {
  const { env, write } = claimed();
  write("verdict: block\nfindings: the guard is missing\nbuilt: x\nSome prose review.\n");
  const out = lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.match(out, /warning: .*kept as notes/);
  assert.match(item(env, "DEMO-0001"), /^verdict: block\nbuilt: x\nfindings: the guard is missing\nnotes: Some prose review\.$/m);
  const brief = lkOk(env, ["brief", "DEMO-0001"]);
  assert.match(brief, /Verdict: block/);
  assert.match(brief, /Findings:\n- the guard is missing/);
  assert.match(brief, /Notes:\n- Some prose review\./);
  assert.match(lkOk(env, ["results", "--since", "1d", "--all"]), /verdict block/);
});

test("a result with an invalid file or an unknown blocks target changes nothing", () => {
  const { env, write } = claimed();
  const before = commits(env);
  write("checks: all green\n");
  const bad = lk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /checks entry/);
  write("questions: q\nblocks: DEMO-0099\n");
  const unknown = lk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /blocks DEMO-0099: no such item/);
  write("questions: q\nblocks: DEMO-0001\n");
  assert.match(lk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]).stderr, /cannot block DEMO-0001, the task it came from/);
  assert.equal(lk(env, ["done", "DEMO-0001", "--result-file", "missing.txt"]).status, 1);
  assert.equal(commits(env), before);
  assert.match(item(env, "DEMO-0001"), /^state: claimed$/m);
});

test("--result keeps working and may be combined with a result file", () => {
  const { env, write } = claimed();
  lkOk(env, ["done", "DEMO-0001", "--result", "all good"]);
  assert.match(item(env, "DEMO-0001"), /review result=all good/);
  assert.doesNotMatch(item(env, "DEMO-0001"), /## Result/);
  lkOk(env, ["claim", "DEMO-0002"]);
  write("built: x\n");
  lkOk(env, ["done", "DEMO-0002", "--result", "text wins", "--result-file", "result.txt"]);
  assert.match(item(env, "DEMO-0002"), /review result=text wins/);
  assert.match(item(env, "DEMO-0002"), /## Result\n\nbuilt: x\n/);
});

test("a second result replaces the first after a reject", () => {
  const { env, write } = claimed();
  write("built: first\nchecks: unit: 1/2\n");
  lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.match(item(env, "DEMO-0001"), /^result_red: true$/m);
  lkOk(env, ["reject", "DEMO-0001", "--note", "red"]);
  assert.doesNotMatch(item(env, "DEMO-0001"), /result_red/);
  lkOk(env, ["claim", "DEMO-0001"]);
  write("built: second\nchecks: unit: 2/2\n");
  lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  const text = item(env, "DEMO-0001");
  assert.equal(text.match(/^## Result$/gm).length, 1);
  assert.match(text, /built: second/);
  assert.doesNotMatch(text, /built: first/);
  assert.doesNotMatch(text, /result_red/);
});

test("a red result marks the item and landing is refused without --force, naming the failing checks", () => {
  const { env, write } = claimed();
  write("built: x\nchecks: unit: 3/5\nchecks: lint: 1/1\nchecks: e2e: 0/2\n");
  const out = lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.match(out, /result is red: unit 3\/5, e2e 0\/2; landing needs --force/);
  assert.match(item(env, "DEMO-0001"), /^result_red: true$/m);
  const before = commits(env);
  const r = lk(env, ["done", "DEMO-0001", "--landed"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /DEMO-0001 has a red result \(failing checks: unit 3\/5, e2e 0\/2\)/);
  assert.equal(commits(env), before);
  assert.match(lkOk(env, ["done", "DEMO-0001", "--landed", "--force"]), /DEMO-0001 -> landed/);
});

test("refuseRed passes a green or forced item and names unknown checks when the section is gone", () => {
  const rec = (fm, body = "") => ({ stem: "DEMO-0001", fm, body });
  refuseRed(rec({}), false);
  refuseRed(rec({ result_red: "true" }), true);
  assert.throws(() => refuseRed(rec({ result_red: "true" }), false), /failing checks: unknown/);
});

function redLane() {
  const env = setup();
  projectRepo(env, { gate: ["true"] });
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "feature.txt");
  fs.writeFileSync(path.join(dir, "..", "res.txt"), "built: x\nchecks: unit: 0/1\n");
  lkOkIn(env, env.proj, ["done", id, "--result-file", path.join(dir, "..", "res.txt")]);
  return { env, dir, id };
}

test("lk land refuses a red task before pushing anything, and --force lands it", () => {
  const { env, dir, id } = redLane();
  lkOkIn(env, env.proj, ["set", id, "state=claimed"]);
  const origin = path.join(env.root, "project.git");
  const before = git(origin, "rev-parse", "main").trim();
  const r = lkIn(env, dir, ["land"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /has a red result \(failing checks: unit 0\/1\)/);
  assert.equal(git(origin, "rev-parse", "main").trim(), before);
  assert.match(lkOkIn(env, dir, ["land", "--force"]), /landed /);
  assert.notEqual(git(origin, "rev-parse", "main").trim(), before);
  assert.match(item(env, id), /^state: landed$/m);
});

test("lk accept refuses a red review before touching the lane, and --force lands it", () => {
  const { env, dir, id } = redLane();
  const origin = path.join(env.root, "project.git");
  git(dir, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  git(dir, "checkout", "-q", "-B", "lane/a", "origin/main");
  const r = lkIn(env, dir, ["accept", id]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /has a red result/);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), git(origin, "rev-parse", "main").trim());
  assert.match(lkOkIn(env, dir, ["accept", id, "--force"]), /landed /);
  assert.match(item(env, id), /^state: landed$/m);
});

test("the dashboard counts a review with open questions, unverified work or a red result as needing a look", () => {
  const { env, write } = claimed();
  write("built: x\nchecks: unit: 0/1\nquestions: q one\nquestions: q two\nunverified: load\n");
  lkOk(env, ["done", "DEMO-0001", "--result-file", "result.txt"]);
  assert.match(lkOk(env, []), /^tester {2}1 in review, oldest \d+m, 1 needs a look: lk results$/m);
  const out = JSON.parse(lkOk(env, ["--json"]));
  assert.deepEqual(out.working, []);
  assert.deepEqual(out.review.map((g) => [g.actor, g.count, g.attention]), [["tester", 1, 1]]);
});
