import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, lkIn } from "./helpers.mjs";
import { parsePortfolio } from "../src/portfolio.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const done = { commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };

// Two projects (one, two) set up by the owner's machine m0, a portfolio repository, and
// the hosts m1 and m2, each with its own machine file and lanekit home.
function world(hosts) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-test-")));
  const at = (...parts) => path.join(root, ...parts);
  const w = { root, at };
  w.run = (host, cwd, args) => lkIn({ root, machine: at(`${host}.json`) }, cwd, args, host);
  w.ok = (host, cwd, args) => {
    const r = w.run(host, cwd, args);
    if (r.status !== 0) throw new Error(`lk ${args.join(" ")} on ${host} exited ${r.status}: ${r.stderr}${r.stdout}`);
    return r.stdout.trim();
  };
  const seed = at("seed");
  for (const name of ["one", "two"]) {
    git(root, "init", "--bare", "-q", "-b", "main", at(`${name}.git`));
    fs.mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(seed, "README.md"), `${name}\n`);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "push", "-q", at(`${name}.git`), "main");
    fs.rmSync(seed, { recursive: true });
    fs.writeFileSync(at("m0.json"), JSON.stringify(fs.existsSync(at("m0.json")) ? JSON.parse(fs.readFileSync(at("m0.json"), "utf8")) : { machine: "m0", actor: "owner" }));
    w.ok("m0", root, ["init", "--yes", "--repo", at(`${name}.git`), "--workspace", at("m0", name), "--project", name, "--store", at(`${name}-store.git`)]);
    w.ok("m0", at("m0", name), ["config", "set", "run", JSON.stringify({ models: { default: "m1" } })]);
  }
  git(root, "init", "--bare", "-q", "-b", "main", at("portfolio.git"));
  git(root, "clone", "-q", at("portfolio.git"), at("portfolio"));
  w.portfolio = (change) => {
    const file = at("portfolio", "portfolio.json");
    git(at("portfolio"), "pull", "-q", "--rebase", "origin", "main").length;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    change(json);
    fs.writeFileSync(file, JSON.stringify(json, null, 2));
    git(at("portfolio"), "commit", "-q", "-am", "edit");
    git(at("portfolio"), "push", "-q", "origin", "HEAD:main");
  };
  const project = (name, priority) => ({ name, repository: at(`${name}.git`), store: { remote: at(`${name}-store.git`) }, priority, group: "work" });
  fs.writeFileSync(at("portfolio", "portfolio.json"), JSON.stringify({ projects: [project("one", 20), project("two", 10)], hosts }));
  git(at("portfolio"), "add", "-A");
  git(at("portfolio"), "commit", "-q", "-m", "portfolio");
  git(at("portfolio"), "push", "-q", "origin", "HEAD:main");
  for (const host of ["m1", "m2"]) fs.writeFileSync(at(`${host}.json`), JSON.stringify({ actor: host, runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } }));
  w.profile = (host, name) => w.ok("m0", at("m0", name), ["config", "set", "--machine", host, "lanes", "2"]);
  w.sync = (host) => w.run(host, root, ["machine", "sync", "--portfolio", at("portfolio.git"), "--root", at(host), "--name", host, "--json"]);
  w.machine = (host) => JSON.parse(fs.readFileSync(at(`${host}.json`), "utf8"));
  // The lanes of every project the host registers, as lk lane list sees them in its workspace.
  w.workspaces = (host) => JSON.parse(fs.readFileSync(at(`home-${host}`, "state.json"), "utf8")).workspaces;
  w.lanes = (host) => w.workspaces(host).flatMap((p) => JSON.parse(w.ok(host, p.path, ["lane", "list", "--json"])).map((l) => ({ project: p.name, ...l })));
  w.task = (name, title) => w.ok("m0", at("m0", name), ["new", "task", "--title", title, "--lane", "server"]);
  w.state = (name, id) => JSON.parse(w.ok("m0", at("m0", name), ["show", id, "--json"])).frontmatter.state;
  w.worker = (host) => w.ok(host, at(host, "one"), ["run", "--until-empty"]).split("\n");
  w.scenario = (steps) => {
    fs.writeFileSync(at("scenario.json"), JSON.stringify({ steps }));
    fs.rmSync(at("scenario.json.calls"), { force: true });
    process.env.FAKE_SCENARIO = at("scenario.json");
  };
  return w;
}

const server = (lanes, extra = {}) => ({ lanes, kind: "server", ...extra });
const twoHosts = () => world({ m1: { projects: { one: server(1), two: server(2) } }, m2: { projects: { one: server(1) } } });

function ready(w) {
  for (const [host, name] of [["m1", "one"], ["m1", "two"], ["m2", "one"]]) w.profile(host, name);
  for (const host of ["m1", "m2"]) assert.equal(w.sync(host).status, 0);
}

test("lk machine sync makes the workspaces and lanes the portfolio assigns and writes the machine file", () => {
  const w = twoHosts();
  ready(w);
  const m1 = w.machine("m1");
  assert.equal(m1.machine, "m1");
  assert.deepEqual(m1.portfolio, { remote: w.at("portfolio.git"), branch: "main", root: w.at("m1") });
  assert.equal(m1.projects, undefined, "the workspaces of the host are lk's state");
  assert.deepEqual(w.workspaces("m1"), [
    { name: "two", path: w.at("m1", "two", "code"), priority: 10, group: "work" },
    { name: "one", path: w.at("m1", "one", "code"), priority: 20, group: "work" },
  ]);
  const lanes = w.lanes("m1");
  assert.deepEqual(lanes.map((l) => `${l.project}:${l.name}:${l.kind}:${l.registered}`), ["two:a:server:workspace", "two:b:server:workspace", "one:a:server:workspace"]);
  for (const lane of lanes) assert.equal(git(lane.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.equal(m1.lanes, undefined, "the lanes are folders of the workspaces, not entries of the machine file");
  assert.deepEqual(JSON.parse(fs.readFileSync(w.at("m1", "two", "lanekit.json"), "utf8")).lanes, { a: { kind: "server" }, b: { kind: "server" } });
  assert.equal(m1.runner.bin, FAKE);
  assert.equal(JSON.parse(fs.readFileSync(w.at("m1", "one", "lanekit.json"), "utf8")).project, "one");
  assert.ok(!fs.existsSync(w.at("m1", "one", ".lanekit")));
  const m2 = w.machine("m2");
  assert.deepEqual(w.workspaces("m2").map((p) => p.name), ["one"]);
  assert.ok(!fs.existsSync(w.at("m2", "two")));

  const again = w.sync("m1");
  assert.equal(again.status, 0);
  assert.deepEqual(JSON.parse(again.stdout).projects.map((p) => p.created), [[], []]);
  assert.deepEqual(w.lanes("m1"), lanes);
  assert.match(w.ok("m1", w.root, ["machine", "sync"]), /^m1: 2 of 2 assigned project\(s\) ready/);

  // "lanes" is also the most tasks the host holds in the project at once.
  w.portfolio((json) => (json.hosts.m1.projects.two.lanes = 1));
  w.scenario([done, done]);
  const ids = [w.task("two", "first"), w.task("two", "second")];
  assert.equal(w.ok("m1", w.at("m1", "one"), ["run", "--once"]), `two:a tick: finished ${ids[0]}`);
  assert.equal(w.state("two", ids[1]), "open");
});

test("a host works a project only when the portfolio assigns it and the store has its profile", () => {
  const w = world({ m1: { projects: { one: server(1), two: server(1) } }, m2: { projects: { one: server(1) } } });
  w.profile("m1", "one");
  const first = w.sync("m1");
  assert.equal(first.status, 2);
  const out = JSON.parse(first.stdout);
  assert.deepEqual(out.projects.map((p) => p.name), ["one"]);
  assert.match(out.skipped[0].why, /its store has no profile for m1: lk config set --machine m1 lanes <n>/);
  assert.deepEqual(w.workspaces("m1").map((p) => p.name), ["one"]);
  assert.ok(!w.lanes("m1").some((l) => l.project === "two"));

  w.profile("m1", "two");
  assert.equal(w.sync("m1").status, 0);
  w.scenario([done, done, done]);
  const [a, b] = [w.task("two", "first"), w.task("one", "second")];
  assert.deepEqual(w.worker("m1"), [`two:a tick: finished ${a}`, `one:a tick: finished ${b}`, "stopped: nothing is left"]);

  // The portfolio is read at every check: no machine sync is needed to stop work.
  w.portfolio((json) => delete json.hosts.m1.projects.two);
  const [c, d] = [w.task("two", "third"), w.task("one", "fourth")];
  assert.deepEqual(w.worker("m1"), [`one:a tick: finished ${d}`, "stopped: two: the portfolio does not assign two to m1"]);
  assert.equal(w.state("two", c), "open");
  const left = JSON.parse(w.sync("m1").stdout);
  assert.deepEqual(left.left, ["two"]);
  assert.deepEqual(w.workspaces("m1").map((p) => p.name), ["one"]);

  // The store's side: without the profile the host leaves the project, assigned or not.
  git(w.root, "clone", "-q", w.at("one-store.git"), w.at("scratch"));
  git(w.at("scratch"), "rm", "-q", "config/machines/m1.json");
  git(w.at("scratch"), "commit", "-q", "-m", "drop the profile of m1");
  git(w.at("scratch"), "push", "-q", "origin", "HEAD:main");
  const e = w.task("one", "fifth");
  assert.deepEqual(w.worker("m1"), ["stopped: one: the store of one has no profile for m1"]);
  assert.equal(w.state("one", e), "open");
});

test("a pause in the portfolio stops one host for both its projects, and a host's own priority wins", () => {
  const w = twoHosts();
  ready(w);
  const [a, b] = [w.task("one", "first"), w.task("two", "second")];
  const said = w.ok("m2", w.root, ["pause", "--machine", "m1", "--reason", "holiday"]);
  assert.equal(said, "m1 paused until resumed for all its projects");
  assert.equal(git(w.at("portfolio.git"), "log", "-1", "--format=%s", "main").trim(), "pause(m1): holiday");
  w.scenario([done, done, done, done]);
  assert.deepEqual(w.worker("m1"), ["stopped: paused"]);
  assert.deepEqual([w.state("one", a), w.state("two", b)], ["open", "open"]);
  assert.match(w.ok("m1", w.at("m1", "two"), ["--json"]), /"reason": "holiday"/);

  // m2 works only the first project and is not paused.
  assert.deepEqual(w.worker("m2"), [`one:a tick: finished ${a}`, "stopped: nothing is left"]);
  assert.equal(w.state("two", b), "open");

  const c = w.task("one", "third");
  w.portfolio((json) => (json.hosts.m1.projects.one.priority = 1));
  assert.equal(w.ok("m0", w.root, ["resume", "--machine", "m1", "--project", w.at("m0", "one")]), "m1 resumed");
  assert.deepEqual(w.worker("m1"), ["stopped: paused"]);
  assert.equal(w.ok("m2", w.root, ["resume", "--machine", "m1"]), "m1 resumed for all its projects");
  assert.deepEqual(w.worker("m1"), [`one:a tick: finished ${c}`, `two:a tick: finished ${b}`, "stopped: nothing is left"]);

  const r = w.run("m2", w.root, ["pause", "--machine", "nobody"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /the portfolio names no host nobody/);
  const until = w.ok("m1", w.root, ["pause", "--until", "2999-01-01T00:00:00Z", "--json"]);
  assert.deepEqual(JSON.parse(until), { machine: "m1", pausedUntil: "2999-01-01T00:00:00.000Z", reason: "paused", scope: "portfolio" });
  w.portfolio((json) => assert.deepEqual(json.hosts.m1.paused, { until: "2999-01-01T00:00:00.000Z", reason: "paused" }));
});

test("a project paused on one host is left by that host's worker only, and resuming it brings the host back", () => {
  const w = twoHosts();
  ready(w);
  const [a, b] = [w.task("one", "first"), w.task("two", "second")];
  assert.equal(w.ok("m2", w.root, ["host", "pause", "m1", "--project", "one", "--reason", "build broken"]), "m1 paused in one until resumed");
  w.scenario([done, done, done]);
  assert.deepEqual(w.worker("m1"), [`two:a tick: finished ${b}`, "stopped: one: one is paused on m1: build broken"]);
  assert.equal(w.state("one", a), "open");
  assert.deepEqual(w.worker("m2"), [`one:a tick: finished ${a}`, "stopped: nothing is left"]);
  const c = w.task("one", "third");
  assert.equal(w.ok("m2", w.root, ["host", "resume", "m1", "--project", "one"]), "m1 resumed in one");
  assert.deepEqual(w.worker("m1"), [`one:a tick: finished ${c}`, "stopped: nothing is left"]);
});

test("lk machine sync refuses a host the portfolio does not name, and needs the portfolio once", () => {
  const w = twoHosts();
  fs.writeFileSync(w.at("m3.json"), "{}");
  const none = w.run("m3", w.root, ["machine", "sync"]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /needs --portfolio <remote> the first time/);
  const r = w.run("m3", w.root, ["machine", "sync", "--portfolio", w.at("portfolio.git"), "--name", "m3"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /the portfolio names no host m3; its hosts: m1, m2/);
  assert.deepEqual(w.machine("m3"), {});
});

test("portfolio.json is checked: unknown keys, unlisted projects, lane counts and pauses", () => {
  const p = (hosts, projects = [{ name: "demo", repository: "r" }]) => parsePortfolio("portfolio.json", { projects, hosts });
  const out = p({ laptop: { projects: { demo: { lanes: 2, priority: 3 } }, paused: { reason: "away" } } });
  assert.deepEqual(out.projects, [{ name: "demo", repository: "r", store: { remote: "r", branch: "lanekit/store" }, priority: 100, group: null }]);
  assert.deepEqual(out.hosts.laptop, { projects: { demo: { lanes: 2, kind: "dev", priority: 3, ownPriority: true } }, paused: { pausedUntil: null, reason: "away" } });
  assert.deepEqual(p({ laptop: { projects: { demo: {} } } }).hosts.laptop.projects.demo, { lanes: 1, kind: "dev", priority: 100, ownPriority: false });
  assert.throws(() => p({ laptop: { projects: { other: {} } } }), /names a project that "projects" does not list/);
  assert.throws(() => p({ laptop: { projects: { demo: { lanes: 0 } } } }), /"hosts.laptop.projects.demo.lanes" must be an integer >= 1/);
  assert.throws(() => p({ laptop: { tasks: 1 } }), /unknown key "hosts.laptop.tasks"/);
  assert.throws(() => p({ laptop: { paused: { until: "soon", reason: "x" } } }), /"hosts.laptop.paused.until" must be a time or null/);
  assert.throws(() => p({ "a b": {} }), /is not a machine name/);
  assert.throws(() => p({}, [{ name: "demo", repository: "r" }, { name: "demo", repository: "s" }]), /project demo is listed twice/);
  assert.throws(() => p({}, [{ name: "demo" }]), /"projects\[0\].repository" must be a non-empty string/);
});
