import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadMachine, loadProject } from "../src/config.mjs";
import { decideStart, startDecision } from "../src/portfolio.mjs";
import { git, lk, lkIn, lkOk, lkOkIn, setup } from "./helpers.mjs";

function second(env, name, prefix, extra = {}) {
  const other = setup({ init: false });
  const config = { ...other.config, project: name, idPrefix: prefix, ...extra };
  fs.writeFileSync(path.join(other.proj, "lanekit.json"), JSON.stringify(config));
  lkOkIn(env, other.proj, ["store", "init"]);
  return other;
}

function machineWith(env, extra) {
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", actor: "tester", user: "user", ...extra }));
}

const pick = (over) => ({ self: { name: "p", priority: 5 }, others: [{ name: "q", priority: 1, eligible: 2, freeLanes: 1 }], active: 1, cap: 2, ...over });

test("yield decision: only under capacity pressure, only for a strictly higher priority with work and a free lane", () => {
  assert.deepEqual(decideStart(pick({})), { action: "yield", to: "q" });
  assert.deepEqual(decideStart(pick({ active: 0 })), { action: "start" });
  assert.deepEqual(decideStart(pick({ active: 2 })), { action: "wait", active: 2, cap: 2 });
  assert.deepEqual(decideStart(pick({ cap: null })), { action: "start" });
  assert.deepEqual(decideStart(pick({ others: [{ name: "q", priority: 5, eligible: 2, freeLanes: 1 }] })), { action: "start" });
  assert.deepEqual(decideStart(pick({ others: [{ name: "q", priority: 9, eligible: 2, freeLanes: 1 }] })), { action: "start" });
  assert.deepEqual(decideStart(pick({ others: [{ name: "q", priority: 1, eligible: 0, freeLanes: 1 }] })), { action: "start" });
  assert.deepEqual(decideStart(pick({ others: [{ name: "q", priority: 1, eligible: 2, freeLanes: 0 }] })), { action: "start" });
  assert.deepEqual(decideStart(pick({ others: [] })), { action: "start" });
  const two = [
    { name: "z", priority: 2, eligible: 1, freeLanes: 1 },
    { name: "a", priority: 2, eligible: 1, freeLanes: 1 },
    { name: "m", priority: 1, eligible: 0, freeLanes: 1 },
  ];
  assert.deepEqual(decideStart(pick({ others: two })), { action: "yield", to: "a" });
  assert.deepEqual(decideStart(pick({ cap: 3, active: 1 })), { action: "start" });
});

test("portfolio lists projects by priority from any directory and lists an unreadable store with the reason", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "Alpha", "--id", "alpha"]);
  lkOk(env, ["new", "task", "--title", "demo work", "--plan", "alpha"]);
  const t = lkOk(env, ["new", "task", "--title", "demo landed", "--plan", "alpha"]);
  lkOk(env, ["claim", t]);
  lkOk(env, ["done", t, "--landed"]);
  lkOk(env, ["ask", "--title", "demo question", "--who", "user"]);
  const other = second(env, "other", "OTH");
  lkOkIn(env, other.proj, ["new", "task", "--title", "other work"]);
  machineWith(env, {
    projects: [
      { name: "demo", path: env.proj, priority: 2, group: "acme" },
      { name: "other", path: other.proj, priority: 1, group: "acme" },
      { name: "broken", path: path.join(env.root, "missing"), priority: 3, group: "beta" },
    ],
  });
  const rows = JSON.parse(lkOkIn(env, env.root, ["portfolio", "--json"]));
  assert.deepEqual(rows.map((r) => r.name), ["other", "demo", "broken"]);
  assert.equal(rows[0].next, "other work");
  assert.equal(rows[1].percent, 50);
  assert.equal(rows[1].waitingOnUser, 1);
  assert.match(rows[2].error, /no lanekit\.json/);
  const text = lkOkIn(env, env.root, ["portfolio"]);
  assert.match(text, /^other +acme {2}░+ {2}nothing planned {2}0 in flight {2}0 items waiting on you\n {2,}next: other work\ndemo +acme {2}█+░+ +50%/);
  assert.match(text, /broken +beta {2}cannot read: /);
  assert.deepEqual(JSON.parse(lkOkIn(env, env.root, ["portfolio", "--group", "beta", "--json"])).map((r) => r.name), ["broken"]);
  assert.equal(JSON.parse(lkOkIn(env, env.root, ["portfolio", "--offline", "--json"])).length, 3);
});

test("portfolio keeps every project's data in its own store", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "secret demo task"]);
  const other = second(env, "other", "OTH");
  lkOkIn(env, other.proj, ["new", "task", "--title", "secret other task"]);
  machineWith(env, { projects: [{ name: "demo", path: env.proj }, { name: "other", path: other.proj }] });
  lkOkIn(env, env.root, ["portfolio"]);
  assert.deepEqual(git(env.remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n").filter((f) => f.startsWith("items/") && !f.endsWith(".gitkeep")), ["items/DEMO-0001.md"]);
  assert.deepEqual(git(other.remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n").filter((f) => f.startsWith("items/") && !f.endsWith(".gitkeep")), ["items/OTH-0001.md"]);
});

test("machine.json project entries are validated", () => {
  const env = setup();
  for (const bad of [{ projects: {} }, { projects: [{ path: "x" }] }, { projects: [{ name: "a", path: "x", priority: "high" }] }, { projects: [{ name: "a", path: "x", group: 3 }] }, { projects: [{ name: "a", path: "x" }, { name: "a", path: "y" }] }]) {
    machineWith(env, bad);
    const r = lk(env, ["portfolio"]);
    assert.equal(r.status, 1, JSON.stringify(bad));
    assert.match(r.stderr, /machine\.json/);
  }
  machineWith(env, { projects: [{ name: "a", path: "x", extra: true }] });
  assert.equal(lk(env, ["portfolio"]).status, 0);
});

function runnerWorld({ otherClaimed = false, otherLane = true, otherTask = true } = {}) {
  const env = setup();
  const task = lkOk(env, ["new", "task", "--title", "demo work"]);
  const mine = lkOk(env, ["new", "task", "--title", "already running"]);
  lkOk(env, ["claim", mine, "--as", "m:x"]);
  const other = second(env, "other", "OTH", { run: { models: { default: "m1" } } });
  const otherId = otherTask ? lkOkIn(env, other.proj, ["new", "task", "--title", "urgent"]) : null;
  if (otherClaimed) lkOkIn(env, other.proj, ["claim", otherId, "--as", "m:s"]);
  const lanes = otherLane ? [{ project: "other", name: "s", path: other.proj, kind: "server" }] : [];
  machineWith(env, {
    maxActiveLanes: 2,
    lanes,
    projects: [
      { name: "demo", path: env.proj, priority: 5 },
      { name: "other", path: other.proj, priority: 1 },
    ],
  });
  Object.assign(process.env, { LANEKIT_HOME: path.join(env.root, "home-a"), LANEKIT_MACHINE: env.machine });
  const project = { ...loadProject(env.proj, env.proj) };
  const state = { records: [], byId: new Map() };
  const ctx = { machine: loadMachine(), project, home: process.env.LANEKIT_HOME };
  const store = fs.existsSync(path.join(ctx.home, "stores", "demo"));
  assert.ok(store);
  return { ctx, task, env };
}

async function stateOf(ctx) {
  const { createStore } = await import("../src/store.mjs");
  return createStore(ctx.project, ctx.home).load();
}

test("the runner yields to a higher-priority project that has work and a free lane", async () => {
  const { ctx } = runnerWorld();
  assert.deepEqual(startDecision(ctx, await stateOf(ctx), () => true), { action: "yield", to: "other" });
  assert.deepEqual(startDecision(ctx, await stateOf(ctx), () => false), { action: "start" });
});

test("the runner does not yield when the other project has no free lane, no task, or cannot be read", async () => {
  const noLane = runnerWorld({ otherLane: false });
  assert.deepEqual(startDecision(noLane.ctx, await stateOf(noLane.ctx), () => true), { action: "start" });
  const none = runnerWorld({ otherTask: false });
  assert.deepEqual(startDecision(none.ctx, await stateOf(none.ctx), () => true), { action: "start" });
  const broken = runnerWorld();
  broken.ctx.machine.projects[1].path = path.join(broken.env.root, "missing");
  assert.deepEqual(startDecision(broken.ctx, await stateOf(broken.ctx), () => true), { action: "start" });
});

test("claims in other projects count against maxActiveLanes", async () => {
  const w = runnerWorld({ otherClaimed: true });
  const decision = startDecision(w.ctx, await stateOf(w.ctx), () => true);
  assert.deepEqual(decision, { action: "wait", active: 2, cap: 2 });
});

function addActivity(env, host, lane, record) {
  const clone = path.join(env.root, `activity-${host}-${lane}`);
  git(env.root, "clone", "-q", "-b", "main", env.remote, clone);
  fs.mkdirSync(path.join(clone, "activity", host), { recursive: true });
  fs.writeFileSync(path.join(clone, "activity", host, `${lane}.json`), JSON.stringify(record));
  git(clone, "add", "-A");
  git(clone, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "activity");
  git(clone, "push", "-q", "origin", "main");
}

test("portfolio shows each project's hosts with task, heartbeat and idle time, and what no host may take", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "free work", "--tier", "fast"]);
  lkOk(env, ["new", "task", "--title", "deep work", "--tier", "deep"]);
  lkOk(env, ["new", "task", "--title", "gpu work", "--tier", "fast", "--needs", "gpu"]);
  const held = lkOk(env, ["new", "task", "--title", "held work", "--tier", "fast"]);
  lkOk(env, ["config", "set", "--machine", "laptop", "tiers", '["fast"]']);
  lkOk(env, ["config", "set", "--machine", "server", "tiers", '["fast"]']);
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "laptop", actor: "laptop:a", user: "user" }));
  lkOk(env, ["claim", held]);
  const beat = (minutes, activity) => ({ activity, since: new Date(Date.now() - 3600000).toISOString(), heartbeat: new Date(Date.now() - minutes * 60000).toISOString(), heartbeatSec: 600 });
  addActivity(env, "laptop", "a", beat(2, `building ${held}`));
  addActivity(env, "server", "a", beat(3, "idle"));
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "mac", actor: "tester", user: "user", projects: [{ name: "demo", path: env.proj }] }));
  const [row] = JSON.parse(lkOkIn(env, env.root, ["portfolio", "--json"]));
  assert.deepEqual(row.hosts.map((h) => [h.host, h.state]), [["laptop", "working"], ["server", "idle"]]);
  assert.equal(row.hosts[0].current.id, held);
  assert.deepEqual(row.stuck.map((t) => t.title), ["deep work", "gpu work"]);
  const text = lkOkIn(env, env.root, ["portfolio"]);
  assert.match(text, /next: free work\n {6}laptop {2}working {2}DEMO-0004 \d+m {2}heartbeat 2m ago\n {6}server {2}idle {2}heartbeat 3m ago\n {6}hint: 2 eligible tasks no assigned host may take: DEMO-0002 \(tier deep\)/);
  assert.match(lkOk(env, []), /\nHosts\nlaptop {2}working {2}DEMO-0004 \d+m {2}heartbeat 2m ago\nserver {2}idle {2}heartbeat 3m ago\n/);
});

test("with a portfolio the hosts of a project are the ones it assigns: paused, without a profile, and the dashboard lists every profiled host", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "plain work", "--tier", "fast"]);
  lkOk(env, ["new", "task", "--title", "deep work", "--tier", "deep"]);
  lkOk(env, ["config", "set", "--machine", "laptop", "tiers", '["fast"]']);
  lkOk(env, ["config", "set", "--machine", "spare", "tiers", '["fast"]']);
  const home = path.join(env.root, "home-a", "portfolio");
  fs.mkdirSync(home, { recursive: true });
  const works = { demo: { lanes: 1 } };
  const portfolio = { projects: [{ name: "demo", repository: env.remote }], hosts: { laptop: { projects: works, paused: { reason: "away" } }, nas: { projects: works }, other: { projects: {} } } };
  fs.writeFileSync(path.join(home, "portfolio.json"), JSON.stringify(portfolio));
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "mac", actor: "tester", user: "user", portfolio: { remote: env.remote, branch: "main", root: env.root }, projects: [{ name: "demo", path: env.proj }] }));
  const [row] = JSON.parse(lkOkIn(env, env.root, ["portfolio", "--offline", "--json"]));
  assert.deepEqual(row.hosts.map((h) => [h.host, h.state]), [["laptop", "paused"], ["nas", "no profile"]]);
  assert.deepEqual(row.hosts[0].paused, { until: null, reason: "away" });
  assert.deepEqual(row.stuck.map((t) => [t.title, t.why.map((w) => w.why)]), [["deep work", ["this machine's profile takes tiers fast, not deep", "no profile for nas"]]]);
  assert.match(lkOkIn(env, env.root, ["portfolio", "--offline"]), /\n {6}nas {5}no profile\n {6}hint: 1 eligible task no assigned host may take: DEMO-0002 \(tier deep, no profile for nas\)/);
  const dash = lkOk(env, []);
  assert.match(dash, /\nHosts\nlaptop {2}paused {2}away {2}no heartbeat\nspare {3}idle {2}no heartbeat$/);
});
