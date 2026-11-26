import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { sessionFor } from "../src/commands/ui.mjs";
import { loadProject } from "../src/config.mjs";
import { createStore } from "../src/store.mjs";
import { entryOf, initialView, oldestFirst, reduce, renderInbox, toKey } from "../src/ui/inbox.mjs";
import { git, lk, lkOk, setup, storeDir } from "./helpers.mjs";

const key = (ch, name = ch) => toKey(ch, { name });
const ENTER = toKey("\r", { name: "return" });
const digest = (id, options, recommended) => ({ id, question: `question ${id}`, blocked: [], options, recommended });
const rec = (created, kind = "question", summary) => ({ fm: { kind, created, ...(summary ? { summary } : {}) } });
const AB = [
  { key: "A", text: "Keep" },
  { key: "B", text: "Change" },
  { key: "C", text: "Drop" },
];

function view() {
  const entries = oldestFirst([
    entryOf(rec("2026-11-19"), digest("DEMO-0002", AB, "B")),
    entryOf(rec("2026-11-18", "task", "Why it matters"), digest("DEMO-0007", [], null)),
    entryOf(rec("2026-11-19"), digest("DEMO-0001", AB, undefined)),
  ]);
  return initialView(entries, "user");
}

test("the inbox view lists the oldest question first, with the recommended option first and marked", () => {
  const v = view();
  assert.deepEqual(v.entries.map((e) => e.id), ["DEMO-0007", "DEMO-0001", "DEMO-0002"]);
  assert.deepEqual(v.entries[2].options.map((o) => [o.key, o.recommended]), [["B", true], ["A", false], ["C", false]]);
  const text = renderInbox(v, { width: 80 });
  assert.match(text, /^Inbox: 3 questions wait on user, oldest first$/m);
  assert.match(text, /^ {5}Why it matters$/m);
  assert.match(text, /^ {5}1\) B {2}Change {2}\(recommended\)\n {5}2\) A {2}Keep\n {5}3\) C {2}Drop$/m);
  assert.ok(text.indexOf("DEMO-0007") < text.indexOf("DEMO-0001") && text.indexOf("DEMO-0001") < text.indexOf("DEMO-0002"));
  assert.doesNotMatch(text, /›/);
  assert.match(renderInbox(v, { interactive: true }), /^› 1\. DEMO-0007/m);
  assert.equal(renderInbox(initialView([], "user")), "No questions wait on user.");
});

test("a number key answers the marked question with the option in display order, and carries the note", () => {
  let v = view();
  let r = reduce(v, key("1"));
  assert.equal(r.action, null);
  assert.match(r.view.message, /DEMO-0007 has no options/);
  for (const k of [key("", "down"), key("j")]) v = reduce(v, k).view;
  assert.equal(v.cursor, 2);
  assert.equal(reduce(v, key("j")).view.cursor, 2);
  assert.deepEqual(reduce(v, key("1")).action, { type: "answer", id: "DEMO-0002", key: "B", note: undefined });
  assert.deepEqual(reduce(v, key("3")).action, { type: "answer", id: "DEMO-0002", key: "C", note: undefined });
  assert.equal(reduce(v, key("4")).action, null);
  for (const k of [key("n"), key("o"), key("k"), key("x"), key("", "backspace"), key(" ", "space"), key("y"), ENTER]) v = reduce(v, k).view;
  assert.equal(v.notes["DEMO-0002"], "ok y");
  assert.equal(v.mode, "browse");
  assert.match(renderInbox(v, { interactive: true }), /^ {5}Note: ok y$/m);
  assert.deepEqual(reduce(v, key("2")).action, { type: "answer", id: "DEMO-0002", key: "A", note: "ok y" });
  r = reduce(reduce(v, key("n")).view, key("z"));
  assert.equal(reduce(r.view, key("", "escape")).view.notes["DEMO-0002"], "ok y");
  assert.equal(reduce(r.view, key("1")).action, null);
});

test("only answers and quitting are actions; other keys change nothing in the store", () => {
  const v = view();
  for (const cursor of [0, 2]) {
    for (const k of [key("a"), key("d"), key("x"), key("0"), key("", "delete"), key("", "tab"), ENTER, key("k")]) assert.equal(reduce({ ...v, cursor }, k).action, null);
  }
  assert.deepEqual(reduce(v, key("q")).action, { type: "quit" });
  assert.deepEqual(reduce(v, toKey("\u0003", { name: "c", ctrl: true })).action, { type: "quit" });
  assert.deepEqual(reduce({ ...v, mode: "note" }, toKey("\u0003", { name: "c", ctrl: true })).action, { type: "quit" });
});

const ask = (env, title, who = "user") => lkOk(env, ["ask", "--title", title, "--who", who, "--body", "Context.", "--option", "A=Keep", "--option", "B=Change", "--default", "B"]);
const itemText = (env, id, name = "a") => fs.readFileSync(path.join(storeDir(env, name), "items", `${id}.md`), "utf8").replace(/^answered_at: .*\n/m, "");
const lastSubject = (env) => git(env.remote, "log", "-1", "--format=%s", "main").trim();

function uiSession(env) {
  const store = createStore(loadProject(undefined, env.proj), path.join(env.root, "home-ui"));
  store.sync();
  return { session: sessionFor({ store, machine: { user: "user" }, values: {} }), store };
}

test("answering in lk ui makes the same store change as lk answer", () => {
  for (const [keys, cli] of [
    [["1"], ["B"]],
    [["2"], ["A"]],
    [["n", "w", "h", "y", "return", "2"], ["A", "--note", "why"]],
  ]) {
    const viaCli = setup();
    const viaUi = setup();
    const id = ask(viaCli, "Which way?");
    assert.equal(ask(viaUi, "Which way?"), id);
    lkOk(viaCli, ["answer", id, ...cli]);
    const { session } = uiSession(viaUi);
    for (const k of keys) assert.equal(session.step(k === "return" ? ENTER : key(k)), true);
    assert.equal(session.view().entries.length, 0);
    assert.match(session.view().message, new RegExp(`^${id} -> answered: ${cli[0]}\\) `));
    lkOk(viaUi, ["sync"]);
    assert.equal(itemText(viaUi, id), itemText(viaCli, id));
    assert.equal(lastSubject(viaUi), lastSubject(viaCli));
  }
});

test("lk ui without a terminal prints the owner's inbox, oldest first, and exits 0 without writing", () => {
  const env = setup();
  const first = ask(env, "First?");
  ask(env, "For someone else?", "client");
  const task = lkOk(env, ["new", "task", "--title", "Stuck task"]);
  lkOk(env, ["claim", task, "--as", "m:q"]);
  lkOk(env, ["block", task, "--question", "Which file?", "--who", "user"]);
  const before = git(env.remote, "rev-list", "--count", "main").trim();
  const r = lk(env, ["ui"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Inbox: 2 questions wait on user, oldest first$/m);
  assert.ok(r.stdout.indexOf(first) < r.stdout.indexOf(task));
  assert.match(r.stdout, /^ {5}Which file\?$/m);
  assert.match(r.stdout, /^ {5}1\) B {2}Change {2}\(recommended\)$/m);
  assert.doesNotMatch(r.stdout, /For someone else/);
  assert.match(lk(env, ["ui", "--who", "client"]).stdout, /For someone else/);
  assert.equal(JSON.parse(lk(env, ["ui", "--json"]).stdout).length, 2);
  assert.equal(git(env.remote, "rev-list", "--count", "main").trim(), before);
});
