import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { activityWrites } from "../src/activity.mjs";
import { consoleFor } from "../src/commands/ui.mjs";
import { loadProject } from "../src/config.mjs";
import { openPortfolio, parsePortfolio } from "../src/portfolio.mjs";
import { createStore } from "../src/store.mjs";
import { moveTarget } from "../src/ui/hosts.mjs";
import { toKey } from "../src/ui/inbox.mjs";
import { git, lk, lkOk, setup, writeMachine } from "./helpers.mjs";

const key = (ch, name = ch) => toKey(ch, { name });
const ENTER = toKey("\r", { name: "return" });
const TAB = toKey("\t", { name: "tab" });
const BIG = { width: 120, height: 200 };
const bodyOf = (screen) => screen.split("\n").slice(2, -2);
const footerOf = (screen) => screen.split("\n").at(-1);

// The project demo with its store, a portfolio repository with the projects docs and demo
// and the hosts laptop, m (this machine, with two lanes in demo), server and spare.
function world() {
  const env = setup();
  env.portfolio = path.join(env.root, "portfolio.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", env.portfolio);
  const seed = path.join(env.root, "seed");
  git(env.root, "clone", "-q", env.portfolio, seed);
  const project = (name, priority) => ({ name, repository: path.join(env.root, `${name}.git`), store: { remote: name === "demo" ? env.remote : path.join(env.root, `${name}-store.git`), branch: "main" }, priority });
  fs.writeFileSync(
    path.join(seed, "portfolio.json"),
    JSON.stringify({
      projects: [project("docs", 10), project("demo", 20)],
      hosts: {
        laptop: { projects: { demo: { lanes: 2 }, docs: { lanes: 1 } } },
        m: { projects: { demo: { lanes: 1 } } },
        server: { projects: { demo: { lanes: 3, kind: "server", priority: 5 } } },
        spare: { projects: {} },
      },
    }),
  );
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "portfolio");
  git(seed, "push", "-q", "origin", "HEAD:main");
  env.spec = { remote: env.portfolio, branch: "main", root: path.join(env.root, "ws") };
  env.lanes = ["a", "b"].map((name) => ({ project: "demo", name, path: path.join(env.root, `lane-${name}`) }));
  env.entry = { name: "demo", path: env.proj, priority: 100 };
  writeMachine(env, { portfolio: env.spec, projects: [{ name: "demo", path: env.proj }], lanes: env.lanes });
  env.home = path.join(env.root, "home-ui");
  return env;
}

const portfolioJson = (env) => git(env.portfolio, "show", "main:portfolio.json").replaceAll(env.root, "<root>");
const subject = (env) => git(env.portfolio, "log", "-1", "--format=%s", "main").trim();
const hostsOf = (env) => JSON.parse(portfolioJson(env)).hosts;

function hostConsole(env, extra = {}, sync = true) {
  if (sync) openPortfolio(env.spec, env.home).sync();
  const project = loadProject(undefined, env.proj);
  const store = createStore(project, env.home);
  store.sync();
  const machine = { machine: "m", user: "user", actor: "tester", lanes: env.lanes, projects: [env.entry], portfolio: env.spec, ...extra };
  const ctx = { project, store, home: env.home, lane: null, actor: "tester", machine, values: {} };
  return { con: consoleFor(ctx), ctx, store };
}

function press(con, keys) {
  for (const k of keys) {
    if (k === "return") con.step(ENTER);
    else for (const ch of k) con.step(ch === " " ? key(" ", "space") : key(ch));
  }
}

function markOn(con, id) {
  while (con.state().tab !== "hosts") con.step(TAB);
  con.step(key("g"));
  for (let i = 0; i < 50 && con.state().marked?.id !== id; i++) con.step(key("j"));
  assert.equal(con.state().marked?.id, id);
}

const profiles = (env) => {
  for (const host of ["laptop", "m", "server"]) lkOk(env, ["config", "set", "--machine", host, "lanes", "2"]);
};
const pauseHost = (env, host) => lkOk(env, ["host", "pause", host, "--reason", "away"]);
const pauseProject = (env, host, project) => lkOk(env, ["host", "pause", host, "--project", project, "--reason", "away"]);

const ACTIONS = [
  ["pause a host", "laptop", ["p", "holiday", "return"], ["host", "pause", "laptop", "--reason", "holiday"], "laptop paused until resumed for all its projects"],
  ["pause a host without a reason", "laptop", ["p", "return"], ["host", "pause", "laptop"], "laptop paused until resumed for all its projects"],
  ["resume a host", "laptop", ["c"], ["host", "resume", "laptop"], "laptop resumed for all its projects", (env) => pauseHost(env, "laptop")],
  ["pause a project on a host", "laptop/docs", ["p", "away", "return"], ["host", "pause", "laptop", "--project", "docs", "--reason", "away"], "laptop paused in docs until resumed"],
  ["resume a project on a host", "laptop/docs", ["c"], ["host", "resume", "laptop", "--project", "docs"], "laptop resumed in docs", (env) => pauseProject(env, "laptop", "docs")],
  ["move a project up", "laptop/demo", ["u"], ["project", "priority", "demo", "9", "--host", "laptop"], "demo priority 9 on laptop"],
  ["move a project down", "laptop/docs", ["d"], ["project", "priority", "docs", "21", "--host", "laptop"], "docs priority 21 on laptop"],
  ["assign a project", "server", ["a", "docs 2", "return"], ["host", "assign", "server", "--project", "docs", "--lanes", "2"], "server works docs with 2 lanes"],
  ["assign a project to a host with the default lanes", "spare", ["a", "demo", "return"], ["host", "assign", "spare", "--project", "demo"], "spare works demo with 1 lane"],
  ["remove a project", "laptop/docs", ["x", "y", "return"], ["host", "unassign", "laptop", "--project", "docs"], "laptop no longer works docs"],
  ["change the lanes of a project", "laptop/demo", ["n", "1", "return"], ["host", "lanes", "laptop", "1", "--project", "demo"], "laptop works demo with 1 lane"],
];

for (const [name, id, keys, cli, said, before] of ACTIONS) {
  test(`the Hosts tab: ${name} makes the same portfolio change as lk ${cli.slice(0, cli[0] === "host" ? 2 : 2).join(" ")}`, () => {
    const viaCli = world();
    const viaUi = world();
    if (before) for (const env of [viaCli, viaUi]) before(env);
    lkOk(viaCli, cli);
    const { con } = hostConsole(viaUi);
    markOn(con, id);
    const head = subject(viaUi);
    press(con, keys);
    assert.equal(con.state().message, said);
    assert.equal(con.state().prompt, null);
    assert.equal(portfolioJson(viaUi), portfolioJson(viaCli));
    assert.equal(subject(viaUi), subject(viaCli));
    assert.notEqual(subject(viaUi), head);
  });
}

test("lk host pause and resume without --project are lk pause and lk resume --machine", () => {
  const a = world();
  const b = world();
  assert.equal(lkOk(a, ["host", "pause", "laptop", "--until", "2999-01-01T00:00:00Z", "--reason", "trip"]), "laptop paused until 2999-01-01T00:00:00.000Z for all its projects");
  lkOk(b, ["pause", "--machine", "laptop", "--until", "2999-01-01T00:00:00Z", "--reason", "trip"]);
  assert.equal(portfolioJson(a), portfolioJson(b));
  assert.equal(subject(a), "pause(laptop): trip");
  assert.equal(subject(a), subject(b));
  assert.equal(lkOk(a, ["host", "resume", "laptop"]), "laptop resumed for all its projects");
  lkOk(b, ["resume", "--machine", "laptop"]);
  assert.equal(portfolioJson(a), portfolioJson(b));
  assert.equal(subject(a), "resume(laptop)");
});

test("one project paused on a host is in the portfolio, shown, and left alone by that host's worker only", () => {
  const env = world();
  profiles(env);
  assert.equal(lkOk(env, ["host", "pause", "laptop", "--project", "demo", "--reason", "build broken"]), "laptop paused in demo until resumed");
  assert.equal(subject(env), "pause(laptop/demo): build broken");
  assert.deepEqual(hostsOf(env).laptop.projects.demo, { lanes: 2, paused: { until: null, reason: "build broken" } });
  assert.equal(hostsOf(env).laptop.paused, undefined);
  const portfolio = parsePortfolio("portfolio.json", JSON.parse(portfolioJson(env)));
  assert.deepEqual(portfolio.hosts.laptop.projects.demo.paused, { pausedUntil: null, reason: "build broken" });
  assert.equal(portfolio.hosts.laptop.projects.docs.paused, undefined);
  assert.match(lkOk(env, ["host", "list"]), /^ {2}demo {2}priority 20 {2}2 lanes {2}dev {2}paused {2}build broken/m);
  assert.match(lkOk(env, ["host", "list"]), /^ {2}docs {2}priority 10 {2}1 lane {2}dev/m);
  const out = JSON.parse(lkOk(env, ["host", "list", "--json"]));
  assert.equal(out.hosts.find((h) => h.host === "laptop").projects.find((p) => p.project === "demo").state, "paused");
  assert.equal(out.hosts.find((h) => h.host === "laptop").state, "idle");
  assert.equal(out.hosts.find((h) => h.host === "server").state, "idle");
});

test("a project pause is read by the worker's check, with the host's other projects untouched", async () => {
  const { notWorked, pauseFor } = await import("../src/portfolio.mjs");
  const projects = [{ name: "demo", repository: "r" }, { name: "docs", repository: "s" }];
  const parsed = parsePortfolio("portfolio.json", { projects, hosts: { laptop: { projects: { demo: { paused: { reason: "x" } }, docs: { paused: { until: "2000-01-01T00:00:00Z", reason: "over" } } } } } });
  const view = { error: null, paused: null, projects: parsed.hosts.laptop.projects };
  const machine = { machine: "laptop", profile: {} };
  assert.equal(notWorked(view, machine, "demo"), "demo is paused on laptop: x");
  assert.equal(notWorked(view, machine, "docs"), null);
  const paused = pauseFor({ hosts: parsed.hosts }, "/nowhere", "demo");
  assert.deepEqual(paused("laptop"), { pausedUntil: null, reason: "x" });
  assert.equal(pauseFor({ hosts: parsed.hosts }, "/nowhere", "docs")("laptop"), null);
  assert.throws(() => parsePortfolio("portfolio.json", { projects, hosts: { laptop: { projects: { demo: { paused: { until: "soon", reason: "x" } } } } } }), /"hosts.laptop.projects.demo.paused.until" must be a time or null/);
  assert.throws(() => parsePortfolio("portfolio.json", { projects, hosts: { laptop: { projects: { demo: { paused: {} } } } } }), /"hosts.laptop.projects.demo.paused.reason" must be a non-empty string/);
});

test("lk host assign, unassign and lanes refuse what the portfolio cannot take, and write nothing", () => {
  const env = world();
  const head = subject(env);
  const refused = (args, pattern) => {
    const r = lk(env, ["host", ...args]);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
    assert.equal(subject(env), head);
  };
  refused(["assign", "nobody", "--project", "demo"], /the portfolio names no host nobody/);
  refused(["assign", "server", "--project", "ghost"], /the portfolio lists no project ghost/);
  refused(["assign", "server", "--project", "demo"], /server works demo already: lk host lanes server <n> --project demo/);
  refused(["unassign", "server", "--project", "docs"], /server does not work docs in the portfolio/);
  refused(["pause", "server", "--project", "docs"], /server does not work docs in the portfolio/);
  refused(["lanes", "m", "3", "--project", "demo"], /lanes 3 is more than the 2 lanes m has for demo/);
  const usage = (args, pattern) => {
    const r = lk(env, ["host", ...args]);
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
  };
  usage(["assign", "server"], /needs --project <p>/);
  usage(["lanes", "server", "0", "--project", "demo"], /use a whole number of 1 or more/);
  usage(["assign", "server", "--project", "docs", "--kind", "big"], /use dev or server/);
  usage(["frob", "server"], /^lk: usage: lk host list/);
  usage(["pause"], /^lk: usage: lk host list/);
  assert.equal(subject(env), head);
  assert.equal(lkOk(env, ["host", "lanes", "m", "2", "--project", "demo"]), "m works demo with 2 lanes");
  assert.equal(hostsOf(env).m.projects.demo.lanes, 2);
});

test("the lanes of another host are limited by the lanes its heartbeat records show in the project's store", () => {
  const env = world();
  const { store } = hostConsole(env);
  assert.equal(lkOk(env, ["host", "lanes", "server", "5", "--project", "demo"]), "server works demo with 5 lanes");
  for (const lane of ["a", "b"]) store.write(() => ({ writes: activityWrites(store.dir, `server:${lane}`, "idle", { heartbeatSec: 60 }), message: `activity(server:${lane}): idle`, result: null }));
  const head = subject(env);
  const r = lk(env, ["host", "lanes", "server", "3", "--project", "demo"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lanes 3 is more than the 2 lanes server has for demo/);
  assert.equal(subject(env), head);
  assert.equal(lkOk(env, ["host", "lanes", "server", "2", "--project", "demo"]), "server works demo with 2 lanes");
  assert.equal(lkOk(env, ["host", "lanes", "laptop", "9", "--project", "docs"]), "laptop works docs with 9 lanes");
});

test("lk project priority sets the portfolio's priority, or one host's own, and none removes it", () => {
  const env = world();
  assert.equal(lkOk(env, ["project", "priority", "demo", "3"]), "demo priority 3");
  assert.equal(subject(env), "priority(demo): 3");
  assert.equal(JSON.parse(portfolioJson(env)).projects.find((p) => p.name === "demo").priority, 3);
  assert.equal(lkOk(env, ["project", "priority", "docs", "0", "--host", "laptop"]), "docs priority 0 on laptop");
  assert.equal(subject(env), "priority(laptop/docs): 0");
  assert.equal(hostsOf(env).laptop.projects.docs.priority, 0);
  assert.equal(lkOk(env, ["project", "priority", "docs", "none", "--host", "laptop"]), "docs has no own priority on laptop");
  assert.equal(hostsOf(env).laptop.projects.docs.priority, undefined);
  assert.deepEqual(JSON.parse(lkOk(env, ["project", "priority", "demo", "4", "--json"])), { project: "demo", host: null, priority: 4 });
  const head = subject(env);
  for (const [args, status, pattern] of [
    [["demo", "none"], 1, /name the host with --host/],
    [["demo", "soon"], 1, /use a whole number/],
    [["demo"], 1, /usage: lk project priority/],
    [["ghost", "1"], 2, /the portfolio lists no project ghost/],
    [["docs", "1", "--host", "server"], 2, /server does not work docs in the portfolio/],
    [["docs", "1", "--host", "nobody"], 2, /the portfolio names no host nobody/],
  ]) {
    const r = lk(env, ["project", "priority", ...args]);
    assert.equal(r.status, status, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
  }
  assert.equal(subject(env), head);
});

test("the host commands need a portfolio in the machine file", () => {
  const env = setup();
  for (const args of [["host", "list"], ["host", "pause", "laptop"], ["project", "priority", "demo", "1"]]) {
    const r = lk(env, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /names no portfolio/);
  }
  const tab = lk(env, ["ui", "--tab", "hosts"]);
  assert.equal(tab.status, 1);
  assert.match(tab.stderr, /--tab hosts needs a portfolio/);
});

test("the Hosts tab shows every host with its state, task, heartbeat and projects, and the host's own priority marked", () => {
  const env = world();
  profiles(env);
  const task = lkOk(env, ["new", "task", "--title", "Write the parser"]);
  lkOk(env, ["claim", task, "--as", "laptop:a"]);
  pauseHost(env, "spare");
  const { con, store } = hostConsole(env);
  const beat = (actor, activity, now = new Date()) => store.write(() => ({ writes: activityWrites(store.dir, actor, activity, { heartbeatSec: 60, now }), message: `activity(${actor}): ${activity}`, result: null }));
  beat("laptop:a", `implementing ${task}`);
  beat("server:a", "idle", new Date(Date.now() - 3600000));
  con.refresh();
  const screen = con.screen(BIG);
  assert.match(screen.split("\n")[0], /^\[Overview\] {2}Plans {2} Inbox {2} Lanes {2} Hosts $/);
  while (con.state().tab !== "hosts") con.step(TAB);
  const rows = bodyOf(con.screen(BIG)).filter(Boolean).map((l) => l.slice(2));
  assert.match(rows[0], new RegExp(`^laptop {2}working {2}${task} \\d+\\w+ {2}heartbeat \\d+\\w+ ago$`));
  assert.match(rows[1], /^ {2}docs {2}priority 10 {2}1 lane {2}dev$/);
  assert.match(rows[2], /^ {2}demo {2}priority 20 {2}2 lanes {2}dev {2}working /);
  assert.match(rows[3], /^m {2}idle/);
  assert.match(rows[4], /^ {2}demo {2}priority 20 {2}1 lane {2}dev {2}idle/);
  assert.match(rows[5], /^server {2}no heartbeat since \d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.match(rows[6], /^ {2}demo {2}priority 5\* {2}3 lanes {2}server {2}no heartbeat since /);
  assert.match(rows[7], /^spare {2}paused {2}away {2}no heartbeat$/);
  assert.equal(rows[8], "* the host's own priority for the project");
  assert.equal(con.state().marked.id, "laptop");
  assert.match(footerOf(con.screen({ width: 300, height: 30 })), /^\[p\] pause {2}\[c\] resume {2}\[u d\] move {2}\[n\] lanes {2}\[a\] assign {2}\[x\] remove {2}\[↑↓ j k\] move/);

  const text = lkOk(env, ["host", "list"]).split("\n");
  assert.deepEqual(text.map((l) => l.replace(/\d+\w+ ago|\d+(s|m|h|d)\b/g, "T").replace(/since [\d- :]+$/, "since T")), rows.slice(0, 8).map((l) => l.replace(/\d+\w+ ago|\d+(s|m|h|d)\b/g, "T").replace(/since [\d- :]+$/, "since T")));
  const json = JSON.parse(lkOk(env, ["host", "list", "--json"])).hosts;
  assert.deepEqual(json.map((h) => [h.host, h.state]), [["laptop", "working"], ["m", "idle"], ["server", "no heartbeat"], ["spare", "paused"]]);
  assert.deepEqual(json[0].current.id, task);
  assert.equal(json[0].current.project, "demo");
  assert.deepEqual(json[2].projects.map((p) => [p.project, p.priority, p.ownPriority, p.portfolioPriority]), [["demo", 5, true, 20]]);
  assert.deepEqual(JSON.parse(lkOk(env, ["host", "list", "--project", "docs", "--json"])).hosts.map((h) => h.host), ["laptop"]);

  const printed = lkOk(env, ["ui", "--tab", "hosts"]).split("\n");
  assert.equal(printed.length, 9);
  assert.match(printed[0], /^laptop {2}working /);
});

test("enter shows the detail of a host or of one of its projects, which follows a change", () => {
  const env = world();
  const { con } = hostConsole(env);
  markOn(con, "server");
  con.step(ENTER);
  assert.equal(con.state().overlay.title, "Host server");
  assert.match(con.state().overlay.lines.join("\n"), /demo {2}priority 5\* {2}3 lanes {2}server/);
  assert.match(footerOf(con.screen({ width: 300, height: 30 })), /^\[p\] pause .*\[↑↓\] scroll {2}\[q\] back$/);
  press(con, ["p", "rest", "return"]);
  assert.equal(con.state().message, "server paused until resumed for all its projects");
  assert.match(con.state().overlay.lines[0], /^server {2}paused {2}rest/);
  press(con, ["q"]);
  markOn(con, "server/demo");
  con.step(ENTER);
  assert.equal(con.state().overlay.title, "server / demo");
  assert.deepEqual(con.state().overlay.lines.slice(0, 4), ["host      server", "project   demo", "priority  5 (the host's own; the portfolio's is 20)", "lanes     3"]);
  press(con, ["x", "y", "return"]);
  assert.equal(con.state().message, "server no longer works demo");
  assert.equal(con.state().overlay, null);
  assert.deepEqual(hostsOf(env).server.projects, {});
});

test("a prompt of the Hosts tab takes every key, esc cancels, a refusal shows its reason and a host row does not take a project key", () => {
  const env = world();
  const { con } = hostConsole(env);
  const head = subject(env);
  markOn(con, "laptop/docs");
  press(con, ["p", "q?"]);
  assert.deepEqual([con.state().prompt.draft, con.state().tab], ["q?", "hosts"]);
  assert.equal(con.screen(BIG).split("\n").at(-2), "pause laptop/docs, a reason: q?_");
  assert.equal(footerOf(con.screen(BIG)), "[enter] done  [esc] cancel");
  con.step(key("", "escape"));
  press(con, ["x", "n", "return"]);
  assert.equal(con.state().message, "docs not removed");
  press(con, ["n", "soon", "return"]);
  assert.equal(con.state().message, "lanes: a whole number of 1 or more");
  press(con, ["a", "x y z", "return"]);
  assert.match(con.state().message, /^assign: <project> \[lanes\]/);
  press(con, ["a", "demo", "return"]);
  assert.equal(con.state().message, "laptop works demo already: lk host lanes laptop <n> --project demo");
  press(con, ["a", "ghost", "return"]);
  assert.equal(con.state().message, "the portfolio lists no project ghost");
  press(con, ["u"]);
  assert.equal(con.state().message, "docs is the first project of the host");
  markOn(con, "laptop/demo");
  press(con, ["d"]);
  assert.equal(con.state().message, "demo is the last project of the host");
  markOn(con, "laptop");
  press(con, ["u"]);
  assert.equal(con.state().message, "u works on a project: mark one of laptop's");
  assert.equal(subject(env), head);
  markOn(con, "m");
  press(con, ["n"]);
  assert.equal(con.state().message, "n works on a project: mark one of m's");
  markOn(con, "m/demo");
  press(con, ["n", "5", "return"]);
  assert.equal(con.state().message, "lanes 5 is more than the 2 lanes m has for demo");
  assert.equal(subject(env), head);
  assert.match(con.screen(BIG).split("\n")[0], /\[Hosts\]$/);
  con.step(key("?"));
  const help = con.state().overlay.lines.join("\n");
  for (const text of ["Hosts (when the machine file names a portfolio)", "assign a project to the marked host", "sets the host's own priority"]) assert.ok(help.includes(text), text);
});

test("without a portfolio the console has four tabs, and a portfolio that cannot be read shows why", () => {
  const env = world();
  const { con } = hostConsole(env, { portfolio: null });
  assert.match(con.screen(BIG).split("\n")[0], /^\[Overview\] {2}Plans {2} Inbox {2} Lanes $/);
  for (let i = 0; i < 4; i++) con.step(TAB);
  assert.equal(con.state().tab, "overview");

  fs.rmSync(path.join(env.home, "portfolio"), { recursive: true, force: true });
  const { con: broken } = hostConsole(env, {}, false);
  broken.step(TAB);
  while (broken.state().tab !== "hosts") broken.step(TAB);
  assert.match(bodyOf(broken.screen({ width: 300, height: 30 })).filter(Boolean).join("\n"), /^ {2}the portfolio at .* \(main\) holds no portfolio.json$/);
  assert.equal(broken.state().marked, null);
});

test("a project is moved by one row with the least change, and refused where no value does it", () => {
  const rows = (...ps) => ps.map(([project, priority]) => ({ project, priority }));
  assert.deepEqual(moveTarget(rows(["a", 5], ["b", 20]), "b", -1), { value: 4 });
  assert.deepEqual(moveTarget(rows(["a", 5], ["b", 20]), "a", 1), { value: 21 });
  assert.deepEqual(moveTarget(rows(["a", 100], ["b", 100], ["c", 100]), "b", -1), { value: 99 });
  assert.deepEqual(moveTarget(rows(["a", 100], ["b", 100], ["c", 100]), "b", 1), { value: 101 });
  assert.match(moveTarget(rows(["a", 100], ["b", 100], ["c", 100]), "c", -1).why, /^c cannot move up by one value: lk project priority c <n> --host <host>$/);
  assert.match(moveTarget(rows(["a", 5], ["b", 20]), "a", -1).why, /^a is the first project of the host$/);
  assert.match(moveTarget(rows(["a", 5], ["b", 20]), "b", 1).why, /^b is the last project of the host$/);
  assert.deepEqual(moveTarget(rows(["a", 5], ["b", 6], ["c", 7]), "c", -1), { value: 5 });
});
