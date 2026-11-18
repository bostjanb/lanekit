import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { digestItems, digestText } from "../src/commands/inbox.mjs";
import { buildState, findDefects } from "../src/items.mjs";
import { chosen, inlineOptions, normaliseOption, optionDefects, optionsOf } from "../src/options.mjs";
import { rec } from "./fixtures.mjs";
import { lk, lkOk, setup, storeDir } from "./helpers.mjs";

const FENCE = "```";
const two = ["A=Keep the parser", "B=Rewrite it, with tests"];
const state = (records) => buildState({ config: { idPrefix: "DEMO" }, counters: { DEMO: 9 }, gaps: new Map(), problems: [] }, records);
const read = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const json = (env, args) => JSON.parse(lkOk(env, [...args, "--json"]));

test("options are <key>=<text> entries with distinct one-word keys; recommended and answer_option name one", () => {
  assert.deepEqual(optionDefects({ options: two, recommended: "A", answer_option: "B" }), []);
  assert.deepEqual(optionDefects({}), []);
  assert.deepEqual(optionDefects({ options: ["A=x"] }), ["options needs at least two entries"]);
  assert.deepEqual(optionDefects({ options: ["A=x", "a=y"] }), ["options key a appears twice"]);
  assert.deepEqual(optionDefects({ options: ["A=x", "two words=y"] }), ['options entry "two words=y" is not <key>=<text> with a one-word key']);
  assert.deepEqual(optionDefects({ options: ["A=x", "B"] }), ['options entry "B" is not <key>=<text> with a one-word key']);
  assert.deepEqual(optionDefects({ options: ["A=x", "B= "] }), ['options entry "B= " has no text']);
  assert.deepEqual(optionDefects({ options: two, recommended: "C" }), ["recommended C is not one of the options A, B"]);
  assert.deepEqual(optionDefects({ options: two, recommended: "a" }), ["recommended a is not one of the options A, B"]);
  assert.deepEqual(optionDefects({ recommended: "A" }), ["recommended A needs options"]);
  assert.deepEqual(optionDefects({ options: two, answer_option: "C" }), ["answer_option C is not one of the options A, B"]);
  assert.deepEqual(optionDefects({ answer_option: "A" }), ["answer_option A needs options"]);
});

test("the text keeps everything after the first =, and input is trimmed around it", () => {
  assert.deepEqual(optionsOf({ options: ["A=x = y", "B=z"] }), [{ key: "A", text: "x = y" }, { key: "B", text: "z" }]);
  assert.equal(normaliseOption(" A = Keep it "), "A=Keep it");
  assert.equal(normaliseOption("no equals"), "no equals");
});

test("a bare key selects its option, ignoring case and surrounding space; anything else is no option", () => {
  const fm = { options: two };
  assert.deepEqual(chosen(fm, "A"), { key: "A", text: "Keep the parser" });
  assert.deepEqual(chosen(fm, " b "), { key: "B", text: "Rewrite it, with tests" });
  assert.equal(chosen(fm, "A please"), null);
  assert.equal(chosen(fm, "C"), null);
  assert.equal(chosen({}, "A"), null);
  assert.equal(inlineOptions({ options: two, recommended: "A" }), "A) Keep the parser  B) Rewrite it, with tests  recommended: A");
  assert.equal(inlineOptions({ options: two }), "A) Keep the parser  B) Rewrite it, with tests");
  assert.equal(inlineOptions({}), "");
});

test("lk check validates options, recommended and answer_option on items", () => {
  const s = state([
    rec("DEMO-0001", { kind: "question", title: "q", state: "open", options: two, recommended: "C" }),
    rec("DEMO-0002", { kind: "question", title: "q", state: "open", options: "A=x" }),
    rec("DEMO-0003", { kind: "task", title: "t", state: "open", options: two, recommended: "A", answer_option: "B" }),
    rec("plan-x", { kind: "plan", title: "p", state: "active", options: two }, "plans"),
  ]);
  assert.deepEqual(findDefects(s).map((d) => d.msg), [
    "items/DEMO-0001.md: recommended C is not one of the options A, B",
    "items/DEMO-0002.md: options must be a list",
    "plans/plan-x.md: key options is not valid for plan",
  ]);
});

function digestWorld() {
  const t = (n, fm, body = "") => ({ ...rec(`DEMO-000${n}`, { kind: "task", state: "open", ...fm }), body });
  return state([
    t(1, { title: "Import CSV files", depends_on: ["DEMO-0005"] }),
    t(2, { title: "Import JSON files", depends_on: ["DEMO-0005"] }),
    t(3, { title: "Report import errors", depends_on: ["DEMO-0001"] }),
    t(4, { title: "Show import stats", depends_on: ["DEMO-0003", "DEMO-0006"] }),
    rec("DEMO-0005", { kind: "question", title: "Which parser?", state: "open", waits_on: "sam", options: two, recommended: "A" }),
    rec("DEMO-0006", { kind: "question", title: "Ship before the review?", state: "open", waits_on: "sam" }),
    t(7, { title: "Count rows", state: "needs-input", waits_on: "sam", options: ["file=Per file", "run=Per run"] }, "\n## Question\n\nOld question\n\n## Answer\n\nx\n\n## Question\n\nPer file\nor per run?\n"),
    t(8, { title: "Import XML files", depends_on: ["DEMO-0002"] }),
    t(9, { title: "Count bytes", depends_on: ["DEMO-0007"] }),
  ]);
}

test("the digest lists the most blocking question first with what it blocks, its options and the recommendation", () => {
  const s = digestWorld();
  const items = digestItems(s, ["DEMO-0006", "DEMO-0005", "DEMO-0007"].map((id) => s.byId.get(id)));
  assert.deepEqual(items.map((i) => [i.id, i.blocked.length]), [["DEMO-0005", 5], ["DEMO-0007", 2], ["DEMO-0006", 1]]);
  assert.deepEqual(items[0].blocked.map((b) => b.id), ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0008", "DEMO-0004"]);
  assert.equal(
    digestText(items),
    [
      "3 open questions, most blocking first.",
      "",
      "1. Which parser?",
      "   - Blocks 5: Import CSV files; Import JSON files; Report import errors; and 2 more",
      "   - A) Keep the parser",
      "   - B) Rewrite it, with tests",
      "   - Recommended: A",
      "",
      "2. Per file or per run?",
      "   - Blocks 2: Count rows; Count bytes",
      "   - file) Per file",
      "   - run) Per run",
      "",
      "3. Ship before the review?",
      "   - Blocks 1: Show import stats",
      "",
      'Reply with the question number and an option, for example "1 A", or answer in your own words.',
    ].join("\n"),
  );
  const withIds = digestText(items, { ids: true }).split("\n");
  assert.equal(withIds[2], "1. Which parser? (DEMO-0005)");
  assert.equal(withIds[3], "   - Blocks 5: Import CSV files (DEMO-0001); Import JSON files (DEMO-0002); Report import errors (DEMO-0003); and 2 more");
  assert.doesNotMatch(digestText(items), /DEMO-|sam/);
  assert.equal(digestText(digestItems(s, [s.byId.get("DEMO-0006")])).split("\n").at(-1), "Reply with the question number and your answer.");
  assert.equal(digestText([]), "No open questions.");
  const lone = state([rec("DEMO-0001", { kind: "question", title: "Alone?", state: "open" })]);
  assert.match(digestText(digestItems(lone, lone.records)), /^1 open question, most blocking first\.\n\n1\. Alone\?\n   - Blocks nothing yet\n/);
});

test("lk ask stores --option and --default, and refuses a default that is not an option", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "Import CSV files"]);
  const q = lkOk(env, ["ask", "--title", "Which parser?", "--who", "sam", "--blocks", t, "--option", "A=Keep the parser", "--option", "B = Rewrite it, with tests", "--default", "A"]);
  assert.match(read(env, q), /^options: \[A=Keep the parser, "B=Rewrite it, with tests"\]\nrecommended: A\n/m);
  const cases = [
    [["--default", "A"], /--default needs --option/],
    [["--option", "A=x", "--option", "B=y", "--default", "C"], /recommended C is not one of the options A, B/],
    [["--option", "A=x"], /options needs at least two entries/],
    [["--option", "A=x", "--option", "a=y"], /options key a appears twice/],
    [["--option", "A=x", "--option", "two words=y"], /is not <key>=<text>/],
  ];
  for (const [extra, pattern] of cases) {
    const r = lk(env, ["ask", "--title", "x", "--who", "sam", ...extra]);
    assert.equal(r.status, 1, extra.join(" "));
    assert.match(r.stderr, pattern);
  }
  assert.equal(json(env, ["inbox"]).length, 1);
});

test("lk answer with a bare key stores the key and its text; anything else is free text", () => {
  const env = setup();
  const q1 = lkOk(env, ["ask", "--title", "Which parser?", "--who", "sam", "--option", "A=Keep the parser", "--option", "B=Rewrite it", "--default", "A"]);
  const q2 = lkOk(env, ["ask", "--title", "Which format?", "--who", "sam", "--option", "csv=CSV", "--option", "json=JSON"]);
  const q3 = lkOk(env, ["ask", "--title", "Which name?", "--who", "sam"]);
  assert.equal(lkOk(env, ["answer", q1, "b"]), `${q1} -> answered: B) Rewrite it`);
  const one = read(env, q1);
  assert.match(one, /^answer_option: B$/m);
  assert.match(one, /^answered_at: \d{4}-\d\d-\d\dT/m);
  assert.match(one, /## Answer\n\nRewrite it\n/);
  assert.deepEqual(json(env, ["show", q1]).answerOption, "B");
  assert.deepEqual(JSON.parse(lkOk(env, ["answer", q2, "json", "but", "pretty", "--json"])), { id: q2, state: "answered", option: null, answer: "json but pretty" });
  assert.doesNotMatch(read(env, q2), /answer_option/);
  assert.match(read(env, q2), /## Answer\n\njson but pretty\n/);
  assert.equal(lkOk(env, ["answer", q3, "A"]), `${q3} -> answered`);
  assert.match(read(env, q3), /## Answer\n\nA\n/);
  const typo = lkOk(env, ["ask", "--title", "Typo?", "--who", "sam", "--option", "A=x", "--option", "B=y"]);
  assert.equal(lkOk(env, ["answer", typo, "C"]), `${typo} -> answered (free text, not one of the options A, B)`);
  assert.equal(lkOk(env, ["check"]), "ok");
});

test("lk block takes options for a needs-input task; answering selects one, and a later block replaces them", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "Count rows"]);
  lkOk(env, ["claim", t]);
  lkOk(env, ["block", t, "--question", "Per file or per run?", "--who", "sam", "--option", "file=Per file", "--option", "run=Per run", "--default", "run"]);
  assert.match(lkOk(env, ["inbox"]), new RegExp(`^${t}  task  needs-input  waits_on=sam  blocks=0  Count rows  file\\) Per file  run\\) Per run  recommended: run$`));
  assert.equal(lk(env, ["block", t, "--question", "x", "--default", "run"]).status, 1);
  assert.equal(lkOk(env, ["answer", t, "FILE"]), `${t} -> open: file) Per file`);
  assert.match(read(env, t), /^answer_option: file$/m);
  lkOk(env, ["claim", t]);
  lkOk(env, ["block", t, "--question", "Anything else?", "--who", "sam"]);
  assert.doesNotMatch(read(env, t), /options|recommended|answer_option/);
  assert.equal(lkOk(env, ["check"]), "ok");
});

test("lk inbox shows options inline, lk show in full, and --format md is the digest", () => {
  const env = setup();
  const t = lkOk(env, ["new", "task", "--title", "Import CSV files"]);
  const q = lkOk(env, ["ask", "--title", "Which parser?", "--who", "sam", "--blocks", t, "--option", "A=Keep the parser", "--option", "B=Rewrite it", "--default", "A"]);
  lkOk(env, ["ask", "--title", "Other person", "--who", "kim"]);
  assert.equal(lkOk(env, ["inbox", "--who", "sam"]), `${q}  question  open  waits_on=sam  blocks=1  Which parser?  A) Keep the parser  B) Rewrite it  recommended: A`);
  const row = json(env, ["inbox", "--who", "sam"])[0];
  assert.deepEqual([row.options, row.recommended], [[{ key: "A", text: "Keep the parser" }, { key: "B", text: "Rewrite it" }], "A"]);
  assert.ok(lkOk(env, ["show", q]).endsWith("\n\nOptions:\n  A) Keep the parser  (recommended)\n  B) Rewrite it"));
  assert.deepEqual(json(env, ["show", q]).options.map((o) => o.key), ["A", "B"]);
  const md = lkOk(env, ["inbox", "--who", "sam", "--format", "md"]);
  assert.match(md, /^1 open question, most blocking first\.\n\n1\. Which parser\?\n   - Blocks 1: Import CSV files\n   - A\) Keep the parser\n   - B\) Rewrite it\n   - Recommended: A\n\nReply with/);
  assert.doesNotMatch(md, /sam|kim|DEMO-/);
  assert.match(lkOk(env, ["inbox", "--who", "sam", "--format", "md", "--ids"]), new RegExp(`Which parser\\? \\(${q}\\)\\n   - Blocks 1: Import CSV files \\(${t}\\)`));
  assert.equal(lk(env, ["inbox", "--format", "html"]).status, 1);
  assert.equal(lk(env, ["inbox", "--ids"]).status, 1);
});

const PLAN = (stanza) => `---
key: launch
title: Launch
---

${FENCE}lanekit
task: reader
title: Read CSV
depends: [parser]
exit: tests pass

question: parser
title: Which parser?
waits_on: sam
${stanza}
${FENCE}
`;

test("plan documents accept options and recommended on a question, and lk plan check validates them", () => {
  const env = setup();
  const file = path.join(env.proj, "plan.md");
  fs.writeFileSync(file, PLAN('options: [A=Keep the parser, "B = Rewrite it, with tests"]\nrecommended: A'));
  lkOk(env, ["plan", "apply", "plan.md"]);
  const text = read(env, "DEMO-0002");
  assert.match(text, /^options: \[A=Keep the parser, "B=Rewrite it, with tests"\]\nrecommended: A$/m);
  assert.equal(lk(env, ["plan", "apply", "plan.md"]).stdout.trim().split("\n").at(-1), "no changes");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("recommended: A", "recommended: B"));
  assert.match(lkOk(env, ["plan", "apply", "plan.md"]), /DEMO-0002 recommended: "A" -> "B"/);
  assert.match(read(env, "DEMO-0002"), /^recommended: B$/m);
  lkOk(env, ["answer", "DEMO-0002", "A"]);
  assert.doesNotMatch(lkOk(env, ["plan", "apply", "plan.md", "--dry-run"]), /options|recommended|answer_option/);
  assert.match(lkOk(env, ["plan", "export", "launch"]), /question: question-2 = DEMO-0002\ntitle: Which parser\?\noptions: \[A=Keep the parser, "B=Rewrite it, with tests"\]\nrecommended: B\n/);
  const bad = [
    ["options: [A=x, B=y]\nrecommended: C", /plan\.md:16: recommended C is not one of the options A, B/],
    ["options: [A=x]", /plan\.md:15: options needs at least two entries/],
    ["recommended: A", /plan\.md:15: recommended A needs options/],
  ];
  for (const [stanza, pattern] of bad) {
    fs.writeFileSync(file, PLAN(stanza).replace("key: launch", "key: other"));
    const r = lk(env, ["plan", "check", "plan.md"]);
    assert.equal(r.status, 1, stanza);
    assert.match(r.stdout + r.stderr, pattern);
  }
  fs.writeFileSync(file, PLAN("").replace("exit: tests pass", "exit: tests pass\noptions: [A=x, B=y]"));
  assert.match(lk(env, ["plan", "check", "plan.md"]).stdout + lk(env, ["plan", "check", "plan.md"]).stderr, /field options is not valid for a task/);
});

test("plan apply leaves the options lk block set on a task of the plan alone, and export leaves them out", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "plan.md"), PLAN(""));
  lkOk(env, ["plan", "apply", "plan.md"]);
  lkOk(env, ["answer", "DEMO-0002", "fine"]);
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["block", "DEMO-0001", "--question", "Which?", "--who", "sam", "--option", "A=x", "--option", "B=y"]);
  assert.doesNotMatch(lkOk(env, ["plan", "apply", "plan.md"]), /options|recommended/);
  assert.match(read(env, "DEMO-0001"), /^options: \[A=x, B=y\]$/m);
  const out = path.join(env.proj, "out.md");
  lkOk(env, ["plan", "export", "launch", "--out", out]);
  assert.doesNotMatch(fs.readFileSync(out, "utf8"), /options/);
  assert.equal(lkOk(env, ["plan", "check", "out.md"]).split("\n").at(-1).startsWith("ok"), true);
});
