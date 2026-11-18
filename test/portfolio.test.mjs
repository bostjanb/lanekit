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

test("lk init writes lanekit.json, initialises a local bare store and registers the project", () => {
  const env = setup({ init: false });
  const repo = path.join(env.root, "fresh");
  fs.mkdirSync(repo);
  const store = path.join(env.root, "private-store.git");
  machineWith(env, {});
  const out = JSON.parse(lkOkIn(env, repo, ["init", "--project", "fresh", "--prefix", "FRS", "--store", store, "--integration", "main", "--priority", "3", "--group", "acme", "--json"]));
  assert.equal(out.store, store);
  const config = JSON.parse(fs.readFileSync(path.join(repo, "lanekit.json"), "utf8"));
  assert.deepEqual(config, { project: "fresh", idPrefix: "FRS", store: { remote: store, branch: "main" }, integrationBranch: "main" });
  assert.equal(git(store, "show", "main:counters.json").trim(), '{\n  "FRS": 0\n}');
  assert.deepEqual(JSON.parse(fs.readFileSync(env.machine, "utf8")).projects, [{ name: "fresh", path: fs.realpathSync(repo), priority: 3, group: "acme" }]);
  assert.equal(lkOkIn(env, repo, ["new", "task", "--title", "first"]), "FRS-0001");
  const again = lkIn(env, repo, ["init", "--project", "fresh", "--prefix", "FRS", "--store", store]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /already exists/);
  assert.equal(lkIn(env, repo, ["init", "--project", "x"]).status, 1);
});

test("init failure leaves no lanekit.json behind", () => {
  const env = setup({ init: false });
  const repo = path.join(env.root, "fresh");
  fs.mkdirSync(repo);
  machineWith(env, {});
  const r = lkIn(env, repo, ["init", "--project", "fresh", "--prefix", "lower", "--store", path.join(env.root, "s.git")]);
  assert.equal(r.status, 1);
  assert.ok(!fs.existsSync(path.join(repo, "lanekit.json")));
  assert.deepEqual(JSON.parse(fs.readFileSync(env.machine, "utf8")), { machine: "m", actor: "tester", user: "user" });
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
