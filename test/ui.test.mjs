import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PassThrough } from "node:stream";
import { dashboardModel, renderDashboard } from "../src/commands/overview.mjs";
import { consoleFor, drive, sessionFor } from "../src/commands/ui.mjs";
import { loadProject } from "../src/config.mjs";
import { Refused } from "../src/errors.mjs";
import { createStore } from "../src/store.mjs";
import { applyAction, planPriority } from "../src/ui/actions.mjs";
import { clip } from "../src/ui/console.mjs";
import { entryOf, initialView, oldestFirst, reduce, renderInbox, toKey } from "../src/ui/inbox.mjs";
import { NOW, fixture } from "./fixtures.mjs";
import { git, lk, lkOk, setup, storeDir, waitFor } from "./helpers.mjs";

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

const TAB = toKey("\t", { name: "tab" });
const BACKTAB = toKey("", { name: "tab", shift: true });
const BIG = { width: 102, height: 200 };
const bodyOf = (screen) => screen.split("\n").slice(2, -2);
const footerOf = (screen) => screen.split("\n").at(-1);

function fixtureConsole(opts = {}) {
  const ctx = fixture();
  ctx.store.load = () => ctx.state;
  ctx.values = {};
  return consoleFor(ctx, { now: NOW, ...opts });
}

test("the Overview tab and lk print the same rows for a fixture store", () => {
  const dashboard = renderDashboard(dashboardModel(fixture(), NOW), { width: 100 }).split("\n");
  const con = fixtureConsole();
  const screen = con.screen(BIG);
  assert.match(screen.split("\n")[0], /^\[Overview\] {2}Plans {2} Inbox 1 {2} Lanes $/);
  const body = bodyOf(screen);
  assert.deepEqual(body.slice(0, dashboard.length).map((l) => l.slice(2)), dashboard);
  assert.deepEqual(body.slice(dashboard.length).filter(Boolean), []);
  assert.deepEqual(body.filter((l) => !/^(› | {2}|$)/.test(l)), []);
  assert.equal(con.print("overview", { width: 100 }), dashboard.join("\n"));
  const marked = body.filter((l) => l.startsWith("› "));
  assert.equal(marked.length, 1);
  assert.match(marked[0], /DEMO-0004/);
  assert.match(footerOf(screen), /^\[↑↓ j k\] move {2}\[enter\] detail {2}\[←→ tab\] switch tab {2}\[r\] sync {2}\[\?\] keys {2}\[q\] quit$/);
  for (const line of con.screen({ width: 60, height: 12 }).split("\n")) assert.ok([...line].length <= 60, line);
  assert.equal(con.screen({ width: 60, height: 12 }).split("\n").length, 12);
});

test("the console moves through the rows and the tabs; ? lists every key; q quits", () => {
  const con = fixtureConsole();
  const at = () => con.state().marked;
  assert.deepEqual(at(), { kind: "item", id: "DEMO-0004" });
  con.step(key("k"));
  assert.deepEqual(at(), { kind: "item", id: "DEMO-0004" });
  con.step(key("j"));
  assert.deepEqual(at(), { kind: "item", id: "DEMO-0005" });
  con.step(key("", "down"));
  assert.deepEqual(at(), { kind: "plan", id: "alpha" });
  con.step(toKey("G", { name: "g", shift: true }));
  const last = at();
  con.step(key("j"));
  assert.deepEqual(at(), last);
  assert.equal(last.kind, "item");
  assert.ok(bodyOf(con.screen({ width: 100, height: 12 })).some((l) => l.startsWith("› ") && l.includes(last.id)));
  con.step(key("g"));
  assert.deepEqual(at(), { kind: "item", id: "DEMO-0004" });

  const tabs = [];
  for (const k of [TAB, key("l"), key("", "right"), TAB, BACKTAB, key("h"), key("", "left")]) {
    con.step(k);
    tabs.push(con.state().tab);
  }
  assert.deepEqual(tabs, ["plans", "inbox", "lanes", "overview", "lanes", "inbox", "plans"]);
  assert.deepEqual(at(), { kind: "plan", id: "alpha" });
  const plans = bodyOf(con.screen(BIG)).filter(Boolean);
  assert.equal(plans.length, 4);
  assert.match(plans[0], /^› alpha +active +[█▓░]{10} +\d+% /);
  assert.match(plans.at(-1), /^ {2}delta +done /);
  con.step(key("j"));
  assert.deepEqual(con.state().cursor, { overview: 0, plans: 1, lanes: 0 });

  con.step(key("?"));
  assert.equal(con.state().overlay.kind, "help");
  const help = con.screen(BIG);
  for (const k of ["tab", "enter", "1-9", "ctrl+c", "space", "every 5 s and syncs every 30 s"]) assert.ok(help.includes(k), k);
  assert.equal(footerOf(help), "[q esc ?] back");
  assert.equal(con.step(key("q")), true);
  assert.equal(con.state().overlay, null);
  assert.equal(con.step(key("q")), false);
  assert.equal(fixtureConsole().step(toKey("\u0003", { name: "c", ctrl: true })), false);
  assert.equal(fixtureConsole({ tab: "lanes" }).state().tab, "lanes");
});

function realConsole(env, extra = {}) {
  const project = loadProject(undefined, env.proj);
  const home = path.join(env.root, "home-ui");
  const store = createStore(project, home);
  store.sync();
  const ctx = { project, store, home, lane: null, actor: "tester", machine: { machine: "m", user: "user", actor: "tester", lanes: [], ...extra }, values: {} };
  return { con: consoleFor(ctx), store };
}

test("enter shows the detail of the marked row: the item as lk show prints it, the plan as lk plan show does", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "launch", "--title", "Launch", "--phases", "build"]);
  const task = lkOk(env, ["new", "task", "--title", "Write the parser", "--plan", "launch", "--phase", "build", "--body", Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n")]);
  const question = ask(env, "Which way?");
  const { con } = realConsole(env);
  assert.deepEqual(con.state().marked, { kind: "plan", id: "launch" });
  con.step(ENTER);
  assert.equal(con.state().overlay.title, "Plan launch");
  assert.deepEqual(con.state().overlay.lines, lkOk(env, ["plan", "show", "launch"]).split("\n"));
  con.step(key("", "escape"));
  con.step(toKey("G", { name: "g", shift: true }));
  assert.deepEqual(con.state().marked, { kind: "item", id: task });
  con.step(ENTER);
  const shown = lkOk(env, ["show", task]).split("\n");
  assert.deepEqual(con.state().overlay.lines, shown);
  const small = { width: 80, height: 14 };
  assert.match(con.screen(small).split("\n")[2], new RegExp(`^${task} {2}1-8 of ${shown.length}$`));
  assert.equal(footerOf(con.screen(small)), "[p] priority  [t] tier  [↑↓ j k] scroll  [space b] page  [q esc enter] back");
  con.step(key("j"));
  con.step(key(" ", "space"));
  assert.equal(con.state().overlay.top, 9);
  con.step(toKey("G", { name: "g", shift: true }));
  assert.equal(con.screen(small).split("\n").at(-3), shown.at(-1));
  con.step(key("g"));
  assert.equal(con.state().overlay.top, 0);
  const narrow = con.screen({ width: 24, height: 14 }).split("\n").slice(4, 12);
  assert.deepEqual(narrow.slice(0, 6), ["---", `id: ${task}`, "kind: task", "title: Write the parser", "state: open", "plan: launch"]);
  con.state().overlay.lines.unshift("  a line longer than the screen with-one-very-long-word-in-the-middle");
  assert.deepEqual(con.screen({ width: 24, height: 14 }).split("\n").slice(4, 9), ["  a line longer than the", "    screen", "    with-one-very-long-w", "    ord-in-the-middle", "---"]);
  con.state().overlay.lines.shift();
  con.step(ENTER);
  assert.equal(con.state().overlay, null);

  con.step(TAB);
  con.step(TAB);
  assert.equal(con.state().tab, "inbox");
  assert.match(footerOf(con.screen(BIG)), /^\[1-9\] answer {2}\[n\] note /);
  con.step(ENTER);
  assert.deepEqual(con.state().overlay.lines, lkOk(env, ["show", question]).split("\n"));
});

test("the Inbox tab answers as lk answer does, and a note takes every key until enter", () => {
  const viaCli = setup();
  const viaUi = setup();
  const id = ask(viaCli, "Which way?");
  assert.equal(ask(viaUi, "Which way?"), id);
  lkOk(viaCli, ["answer", id, "A", "--note", "ql"]);
  const { con } = realConsole(viaUi);
  for (const k of [TAB, TAB, key("n"), key("q"), key("l"), ENTER]) assert.equal(con.step(k), true);
  assert.equal(con.state().tab, "inbox");
  assert.match(con.screen(BIG), /^ {5}Note: ql$/m);
  con.step(key("2"));
  assert.match(con.state().message, new RegExp(`^${id} -> answered: A\\) `));
  assert.match(con.screen(BIG), /^No questions wait on user\.$/m);
  lkOk(viaUi, ["sync"]);
  assert.equal(itemText(viaUi, id), itemText(viaCli, id));
  assert.equal(lastSubject(viaUi), lastSubject(viaCli));
});

test("a redraw reads the local checkout and keeps the mark; the Lanes tab lists this machine's lanes", () => {
  const env = setup();
  const first = lkOk(env, ["new", "task", "--title", "First"]);
  const second = lkOk(env, ["new", "task", "--title", "Second"]);
  const lanes = [{ project: "demo", name: "a", path: env.proj }, { project: "demo", name: "rev", path: path.join(env.root, "gone"), kind: "review" }, { project: "other", name: "x", path: env.root }];
  const { con, store } = realConsole(env, { lanes });
  con.step(key("j"));
  assert.deepEqual(con.state().marked, { kind: "item", id: second });
  lkOk(env, ["claim", first, "--as", "m:a"]);
  con.refresh();
  assert.match(con.screen(BIG), /nobody holds a task/);
  store.sync();
  con.refresh();
  assert.match(con.screen(BIG), new RegExp(`^ {2}m:a {2}${first} `, "m"));
  assert.deepEqual(con.state().marked, { kind: "item", id: second });

  con.step(BACKTAB);
  const rows = bodyOf(con.screen({ width: 300, height: 200 })).filter(Boolean);
  assert.equal(rows[0], `› a     dev     holds ${first}  ${env.proj}  First`);
  assert.match(rows[1], /^ {2}rev {3}review {2}idle {2}/);
  assert.ok(!rows.some((r) => /^ {2}x /.test(r)));
  con.step(ENTER);
  assert.equal(con.state().overlay.title, "Lane a");
  assert.ok(con.state().overlay.lines.includes(`state   holds ${first}`));
  assert.ok(con.state().overlay.lines.includes("title: First"));
});

test("lk ui --tab prints one tab without a terminal", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "launch", "--title", "Launch"]);
  assert.match(lkOk(env, ["ui", "--tab", "plans"]), /^launch +proposed +nothing planned +Launch$/);
  assert.equal(lkOk(env, ["ui", "--tab", "overview"]).split("\n").slice(1).join("\n"), lkOk(env, []).split("\n").slice(1).join("\n"));
  assert.match(lkOk(env, ["ui", "--tab", "inbox"]), /^No questions wait on user\.$/);
  const bad = lk(env, ["ui", "--tab", "nope"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--tab must be one of overview, plans, inbox, lanes/);
});

test("the terminal driver draws on the alternate screen, redraws and syncs on its timers, and restores the terminal on q", async () => {
  const input = Object.assign(new PassThrough(), { setRawMode() {} });
  const output = Object.assign(new PassThrough(), { columns: 80, rows: 20, isTTY: false });
  let text = "";
  output.on("data", (d) => (text += d));
  const con = fixtureConsole();
  let refreshes = 0;
  let syncs = 0;
  const refresh = con.refresh;
  con.refresh = () => (refreshes += 1, refresh());
  const done = drive(con, input, output, { redrawMs: 10, syncMs: 80, startSync: (cb) => (syncs += 1, setTimeout(() => cb(syncs === 1 ? "no route" : null), 1)) });
  await waitFor(() => refreshes >= 3 && syncs >= 2, "three redraws and two syncs");
  input.write("r");
  input.write("q");
  await done;
  assert.ok(refreshes >= 3 && syncs >= 2, `${refreshes} redraws, ${syncs} syncs`);
  assert.ok(text.startsWith("\u001b[?1049h\u001b[?25l\u001b[H[Overview]"));
  assert.match(text, /sync failed: no route/);
  assert.ok(text.endsWith("\u001b[?25h\u001b[?1049l"));
  const drawn = refreshes;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(refreshes, drawn);
});

test("clip cuts a coloured line to a width and closes the colour", () => {
  assert.equal(clip("plain text", 20), "plain text");
  assert.equal(clip("plain text", 6), "plain…");
  assert.equal(clip("\u001b[1mbold\u001b[0m and more", 8), "\u001b[1mbold\u001b[0m an…\u001b[0m");
  assert.equal(clip("ab\u001b[2mcdef\u001b[0m", 4), "ab\u001b[2mc…\u001b[0m");
});

const planText = (env, key) => fs.readFileSync(path.join(storeDir(env), "plans", `${key}.md`), "utf8");

function steered() {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "alpha", "--title", "Alpha", "--phases", "build", "--priority", "10"]);
  lkOk(env, ["new", "plan", "--id", "beta", "--title", "Beta", "--priority", "20"]);
  lkOk(env, ["new", "plan", "--id", "gamma", "--title", "Gamma"]);
  lkOk(env, ["new", "plan", "--id", "omega", "--title", "Omega"]);
  env.task = lkOk(env, ["new", "task", "--title", "Write the parser", "--plan", "alpha", "--phase", "build"]);
  return env;
}

function press(con, keys) {
  for (const k of keys) {
    if (k === "return") con.step(ENTER);
    else if (k.length === 1) con.step(k === " " ? key(" ", "space") : key(k));
    else for (const ch of k) con.step(ch === " " ? key(" ", "space") : key(ch));
  }
}

function markOn(con, tab, id) {
  while (con.state().tab !== tab) con.step(TAB);
  con.step(key("g"));
  for (let i = 0; i < 50 && con.state().marked?.id !== id; i++) con.step(key("j"));
  assert.equal(con.state().marked?.id, id);
}

const ACTIONS = [
  ["priority up", "beta", ["u"], ["set", "beta", "priority=9"], "beta priority 9"],
  ["priority up past the plans without one", "omega", ["u"], ["set", "omega", "priority=21"], "omega priority 21"],
  ["priority down", "alpha", ["d"], ["set", "alpha", "priority=21"], "alpha priority 21"],
  ["priority down to none", "beta", ["d"], ["set", "beta", "priority="], "beta has no priority now"],
  ["pause", "alpha", ["p"], ["plan", "pause", "alpha"], "alpha paused"],
  ["resume", "alpha", ["c"], ["plan", "resume", "alpha"], "alpha active", ["plan", "pause", "alpha"]],
  ["drop", "alpha", ["x", "y", "return"], ["plan", "drop", "alpha"], "alpha dropped"],
  ["reopen", "alpha", ["o"], ["plan", "reopen", "alpha"], "alpha active", ["plan", "drop", "alpha"]],
  ["rework with a note", "alpha", ["w", "not yet", "return"], ["plan", "rework", "alpha", "--note", "not yet"], "alpha draft"],
  ["after add", "alpha", ["a", "add beta", "return"], ["plan", "after", "alpha", "add", "beta"], "alpha is after beta"],
  ["after rm", "alpha", ["a", "rm beta", "return"], ["plan", "after", "alpha", "rm", "beta"], "alpha is after nothing", ["plan", "after", "alpha", "add", "beta"]],
];

for (const [name, plan, keys, cli, said, before] of ACTIONS) {
  test(`the Plans tab: ${name} makes the same store change as lk ${cli.slice(0, cli[0] === "plan" ? 2 : 1).join(" ")}`, () => {
    const viaCli = steered();
    const viaUi = steered();
    if (before) for (const env of [viaCli, viaUi]) lkOk(env, before);
    lkOk(viaCli, cli);
    const { con } = realConsole(viaUi);
    markOn(con, "plans", plan);
    press(con, keys);
    assert.equal(con.state().message, said);
    assert.equal(con.state().prompt, null);
    assert.deepEqual(con.state().marked, { kind: "plan", id: plan });
    lkOk(viaUi, ["sync"]);
    assert.equal(planText(viaUi, plan), planText(viaCli, plan));
    assert.equal(lastSubject(viaUi), lastSubject(viaCli));
  });
}

test("the Plans tab: n makes a draft plan as lk plan new --draft does; a prompt takes every key, esc cancels, and no answer to drop keeps the plan", () => {
  const viaCli = steered();
  const viaUi = steered();
  const id = lkOk(viaCli, ["plan", "new", "--draft", "Next", "idea"]);
  const { con } = realConsole(viaUi);
  markOn(con, "plans", "alpha");
  const head = lastSubject(viaUi);
  press(con, ["n", "q?", "\u007f"]);
  con.step(key("", "backspace"));
  assert.deepEqual([con.state().prompt.draft, con.state().tab], ["q", "plans"]);
  assert.equal(con.screen(BIG).split("\n").at(-2), "new draft, its title: q_");
  assert.equal(footerOf(con.screen(BIG)), "[enter] done  [esc] cancel");
  con.step(key("", "escape"));
  press(con, ["n", "return"]);
  assert.equal(con.state().message, "no draft: a title is needed");
  press(con, ["x", "n", "return"]);
  assert.equal(con.state().message, "alpha not dropped");
  press(con, ["a", "beta", "return"]);
  assert.equal(con.state().message, "after: add <ref> or rm <ref>");
  press(con, ["a", "add nothing", "return"]);
  assert.match(con.state().message, /^after nothing: /);
  press(con, ["p", "p"]);
  assert.match(con.state().message, /^alpha is paused; lk plan pause needs /);
  lkOk(viaUi, ["plan", "resume", "alpha"]);
  const paused = lastSubject(viaUi);
  assert.notEqual(paused, head);
  markOn(con, "plans", "omega");
  press(con, ["d"]);
  assert.equal(con.state().message, "omega cannot move down: no plan with a priority is below it");
  markOn(con, "plans", "alpha");
  press(con, ["u"]);
  assert.equal(con.state().message, "alpha is the first plan");
  assert.equal(lastSubject(viaUi), paused);
  press(con, ["n", "Next idea", "return"]);
  assert.equal(con.state().message, `${id} is a new draft`);
  lkOk(viaUi, ["sync"]);
  assert.equal(planText(viaUi, id), planText(viaCli, id));
  assert.equal(lastSubject(viaUi), lastSubject(viaCli));
  assert.match(footerOf(con.screen({ width: 300, height: 30 })), /^\[u d\] priority {2}\[p\] pause {2}\[c\] resume {2}\[x\] drop {2}\[o\] reopen {2}\[w\] rework {2}\[a\] after {2}\[n\] draft {2}/);
});

test("the detail of a plan takes the plan keys and shows the plan again", () => {
  const viaUi = steered();
  const { con } = realConsole(viaUi);
  markOn(con, "plans", "alpha");
  con.step(ENTER);
  assert.match(footerOf(con.screen({ width: 300, height: 30 })), /^\[u d\] priority .*\[a\] after {2}\[↑↓\] scroll {2}\[q\] back$/);
  press(con, ["p"]);
  assert.equal(con.state().message, "alpha paused");
  assert.deepEqual(con.state().overlay.lines, lkOk(viaUi, ["plan", "show", "alpha"]).split("\n"));
  assert.match(con.state().overlay.lines.join("\n"), /paused/);
});

for (const [name, keys, pair, said] of [
  ["priority", ["p", "5", "return"], "priority=5", "priority 5"],
  ["tier", ["t", "deep", "return"], "tier=deep", "tier deep"],
]) {
  test(`the detail of an item: ${name} makes the same store change as lk set`, () => {
    const viaCli = steered();
    const viaUi = steered();
    lkOk(viaCli, ["set", viaCli.task, pair]);
    const { con } = realConsole(viaUi);
    markOn(con, "overview", viaUi.task);
    press(con, keys.slice(0, 1));
    assert.equal(con.state().prompt, null);
    con.step(ENTER);
    press(con, keys);
    assert.equal(con.state().message, `${viaUi.task} ${said}`);
    assert.deepEqual(con.state().overlay.lines, lkOk(viaUi, ["show", viaUi.task]).split("\n"));
    assert.equal(itemText(viaUi, viaUi.task), itemText(viaCli, viaCli.task));
    assert.equal(lastSubject(viaUi), lastSubject(viaCli));
    press(con, [name[0], "return"]);
    assert.equal(con.state().message, `${viaUi.task} has no ${name} now`);
    assert.equal(lastSubject(viaUi), `set(${viaUi.task}): ${name}=`);
  });
}

test("a wrong priority or tier is refused with the reason, and a claimed item keeps its paths, dependencies and state", () => {
  const env = steered();
  const { con, store } = realConsole(env);
  markOn(con, "overview", env.task);
  con.step(ENTER);
  const head = lastSubject(env);
  press(con, ["p", "soon", "return"]);
  assert.equal(con.state().message, "priority soon: use a whole number");
  press(con, ["t", "huge", "return"]);
  assert.match(con.state().message, /tier huge is not one of /);
  assert.equal(lastSubject(env), head);
  applyAction(store, "tester", { type: "set", id: env.task, change: { paths: ["src/"] } });
  lkOk(env, ["set", env.task, "state=claimed", "claimed_by=m:a", `claimed_at=${new Date().toISOString()}`]);
  const claimed = lastSubject(env);
  for (const change of [{ paths: ["lib/"] }, { depends_on: ["DEMO-0009"] }, { state: "open" }, { priority: "1", state: "open" }]) {
    assert.throws(() => applyAction(store, "tester", { type: "set", id: env.task, change }), (e) => e instanceof Refused && new RegExp(`^${env.task} is claimed by m:a; its (paths|depends_on|state) cannot change now$`).test(e.message));
  }
  assert.equal(lastSubject(env), claimed);
  con.refresh();
  press(con, ["p", "3", "return"]);
  assert.equal(con.state().message, `${env.task} priority 3`);
});

test("planPriority gives the priority that moves a plan one row", () => {
  const plans = [{ key: "a", priority: 10 }, { key: "b", priority: 20 }, { key: "c", priority: null }, { key: "d", priority: null }];
  assert.equal(planPriority(plans, "a", -1), undefined);
  assert.equal(planPriority(plans, "b", -1), 9);
  assert.equal(planPriority(plans, "a", 1), 21);
  assert.equal(planPriority(plans, "b", 1), null);
  assert.equal(planPriority(plans, "c", 1), undefined);
  assert.equal(planPriority(plans, "d", -1), 21);
  assert.equal(planPriority([{ key: "c", priority: null }, { key: "d", priority: null }], "d", -1), 50);
  assert.equal(planPriority(plans, "zz", 1), undefined);
});
