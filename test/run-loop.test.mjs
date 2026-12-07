import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProject } from "../src/config.mjs";
import { exec } from "../src/exec.mjs";
import { GitTimeout } from "../src/git.mjs";
import { syncPortfolioAsync } from "../src/hosts.mjs";
import { createStore } from "../src/store.mjs";
import { git, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, waitFor, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const done = { commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };

// A git:// server that takes the connection and never answers.
async function deadRemote(t) {
  const sockets = [];
  const server = net.createServer((s) => sockets.push(s));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    for (const s of sockets) s.destroy();
    server.close();
  };
  t.after(close);
  return { url: `git://127.0.0.1:${server.address().port}/demo.git`, close };
}

function withEnv(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// Counts the turns of the event loop while `promise` is pending, one every 50 ms at most.
async function turnsWhile(promise) {
  let turns = 0;
  const timer = setInterval(() => (turns += 1), 50);
  try {
    await promise.catch(() => {});
  } finally {
    clearInterval(timer);
  }
  return turns;
}

function world({ steps = [] } = {}) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, pollSec: 1 } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps }));
  process.env.FAKE_SCENARIO = scenario;
  return { env, lane };
}

function secondProject(env) {
  const proj = path.join(env.root, "other");
  fs.mkdirSync(proj);
  const [remote, origin] = [path.join(env.root, "other-store.git"), path.join(env.root, "other.git")];
  for (const bare of [remote, origin]) git(env.root, "init", "--bare", "-q", "-b", "main", bare);
  fs.writeFileSync(path.join(proj, "lanekit.json"), JSON.stringify({ project: "other", idPrefix: "OTH", store: { remote, branch: "main" }, integrationBranch: "main", run: { models: { default: "m1" }, pollSec: 1 } }));
  git(proj, "init", "-q", "-b", "main");
  git(proj, "add", "-A");
  git(proj, "commit", "-q", "-m", "init");
  git(proj, "remote", "add", "origin", origin);
  git(proj, "push", "-q", "origin", "main");
  lkOkIn(env, proj, ["store", "init"]);
  lkOkIn(env, proj, ["lane", "create", "s", "--kind", "server"]);
  return proj;
}

function worker(env) {
  const spawned = lkSpawn(env, env.proj, ["run"]);
  let out = "";
  spawned.child.stdout.on("data", (d) => (out += d));
  return { ...spawned, stdout: () => out };
}

const heartbeatAge = (env) => {
  const file = path.join(env.root, "home-a", "host", "heartbeat.json");
  return fs.existsSync(file) ? Date.now() - Date.parse(JSON.parse(fs.readFileSync(file, "utf8")).at) : Infinity;
};

test("a command past its time limit ends when it exits, although a grandchild still holds its output open", async () => {
  // The shell exits at SIGTERM; the background sleep keeps stdout open, as git's ssh can.
  const started = Date.now();
  const r = await exec(["sh", "-c", "sleep 10 & sleep 30"], { timeoutMs: 500 });
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.ok(took < 3000, `took ${took} ms`);
});

test("lk run --lane writes the local heartbeat with its pid and its lane", async () => {
  const { env } = world();
  const spawned = lkSpawn(env, env.proj, ["run", "--lane", "s"]);
  const file = path.join(env.root, "home-a", "host", "heartbeat.json");
  try {
    await waitFor(() => fs.existsSync(file), "the heartbeat file", 30000);
    const heartbeat = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(heartbeat.pid, spawned.child.pid);
    assert.deepEqual(heartbeat.running, ["demo:s"]);
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0, r.stderr);
});

test("a store sync in the background leaves the event loop free and fails at the time limit; a blocking call to that remote then fails at once", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  store.sync();
  const dead = await deadRemote(t);
  git(store.dir, "remote", "set-url", "origin", dead.url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1", LANEKIT_SLOW_SYNC_SEC: "0" });
  const line = `git fetch with origin (${dead.url}) did not finish within 1 s`;
  const syncing = store.syncAsync();
  const turns = turnsWhile(syncing);
  await assert.rejects(syncing, (e) => e instanceof GitTimeout && e.message.startsWith(line) && !e.message.includes("\n"));
  assert.ok((await turns) >= 10, `the event loop turned ${await turns} times`);
  const started = Date.now();
  assert.throws(() => store.sync(), (e) => e instanceof GitTimeout && e.message.startsWith(line) && e.message.endsWith("not tried again until the worker reaches it in the background"));
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  // A remote that answers, here with a refusal, is let go: the next call tries it again.
  dead.close();
  await assert.rejects(store.syncAsync(), (e) => !(e instanceof GitTimeout));
  assert.throws(() => store.sync(), (e) => !(e instanceof GitTimeout) && e.message.includes("git fetch"));
});

test("the worker's portfolio sync runs in the background and fails at the time limit", async (t) => {
  const env = setup({ init: false });
  const dead = await deadRemote(t);
  const dir = path.join(env.root, "portfolio");
  git(env.root, "init", "-q", dir);
  git(dir, "remote", "add", "origin", dead.url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  const syncing = syncPortfolioAsync({ remote: dead.url, branch: "main" }, dir);
  const turns = turnsWhile(syncing);
  await assert.rejects(syncing, (e) => e instanceof GitTimeout && e.message.startsWith(`git fetch with origin (${dead.url}) did not finish within 1 s`));
  assert.ok((await turns) >= 10, `the event loop turned ${await turns} times`);
});

test("a project whose store never answers costs the worker one time limit; the other project's lanes keep ticking and the local heartbeat stays fresh", async (t) => {
  const { env } = world({ steps: [done] });
  const other = secondProject(env);
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  machine.projects = [{ name: "demo", path: env.proj, priority: 1 }, { name: "other", path: other, priority: 2 }];
  fs.writeFileSync(env.machine, JSON.stringify(machine));
  const id = lkOk(env, ["new", "task", "--title", "one", "--lane", "server"]);
  const dead = await deadRemote(t);
  git(path.join(env.root, "home-a", "stores", "other"), "remote", "set-url", "origin", dead.url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "10" });
  const spawned = worker(env);
  try {
    await waitFor(() => spawned.stderr().includes(`lk run: other: git fetch with origin (${dead.url}) did not finish within 10 s`), "the timeout of the other store", 40000);
    await waitFor(() => spawned.stdout().includes(`demo:s tick: finished ${id}`), "the demo task to be worked", 30000);
    // The tick's own git commands run in the loop (8.10); its first pass after the tick resets the heartbeat.
    await waitFor(() => heartbeatAge(env) < 1000, "a heartbeat after the tick", 30000);
    // Every pass from here finds the other store down and tries it again in the background, so
    // the loop turns about once a second although each of those tries hangs for the whole
    // limit; a loop that waited on them would leave the heartbeat 10 s old and more.
    const ages = [];
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      ages.push(heartbeatAge(env));
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(Math.max(...ages) < 7000, `heartbeat ages ${ages.join(", ")}`);
    assert.equal(spawned.child.exitCode, null);
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0, r.stderr);
  const heartbeat = JSON.parse(fs.readFileSync(path.join(env.root, "home-a", "host", "heartbeat.json"), "utf8"));
  assert.equal(heartbeat.pid, spawned.child.pid);
  assert.deepEqual(Object.keys(heartbeat), ["pid", "at", "running"]);
});

test("a worker whose only store fetch runs out of time logs it and waits for the next pass instead of stopping", async (t) => {
  const { env } = world({ steps: [done] });
  const storeCheckout = path.join(env.root, "home-a", "stores", "demo");
  const dead = await deadRemote(t);
  git(storeCheckout, "remote", "set-url", "origin", dead.url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  const spawned = worker(env);
  try {
    const line = `lk run: demo: git fetch with origin (${dead.url}) did not finish within 1 s`;
    await waitFor(() => spawned.stderr().includes(line), "the timeout line", 30000);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(spawned.child.exitCode, null, spawned.stderr());
    assert.ok(spawned.stderr().split("\n").filter((l) => l.startsWith(line)).length >= 2, spawned.stderr());
    // The remote is back: the background try lets the project go and the next pass works it.
    git(storeCheckout, "remote", "set-url", "origin", env.remote);
    const id = lkOk(env, ["new", "task", "--title", "one", "--lane", "server"], "b");
    await waitFor(() => spawned.stdout().includes(`demo:s tick: finished ${id}`), "the task to be worked", 60000);
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0, r.stderr);
});

test("the worker does not sync a store while a tick of its project runs, and syncs it again after", async () => {
  const { env } = world();
  const marker = path.join(env.root, "agent-started");
  fs.writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify({ steps: [{ ...done, shell: `touch ${marker}`, delayMs: 5000 }] }));
  const id = lkOk(env, ["new", "task", "--title", "one", "--lane", "server"]);
  const mark = path.join(env.root, "home-a", "stores", "demo", ".git", "lanekit-synced");
  const spawned = worker(env);
  try {
    await waitFor(() => fs.existsSync(marker), "the agent to start", 30000);
    // The tick's own sync came before its agent; a pass every second (run.pollSec) would sync again.
    const before = fs.statSync(mark).mtimeMs;
    await new Promise((r) => setTimeout(r, 3500));
    assert.ok(!spawned.stdout().includes(`tick: finished ${id}`), "the agent was still running");
    assert.equal(fs.statSync(mark).mtimeMs, before, "the store was synced while its tick ran");
    await waitFor(() => spawned.stdout().includes(`demo:s tick: finished ${id}`), "the task to be worked", 30000);
    await waitFor(() => fs.statSync(mark).mtimeMs > before, "a sync after the tick", 10000);
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0, r.stderr);
});

test("a project named portfolio is synced and worked while the portfolio remote is down", async (t) => {
  const env = setup();
  const origin = projectRepo(env, { project: "portfolio", run: { models: { default: "m1" }, pollSec: 1 } });
  const bare = path.join(env.root, "portfolio.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", bare);
  const seed = path.join(env.root, "seed");
  git(env.root, "clone", "-q", bare, seed);
  const entry = { name: "portfolio", repository: origin, store: { remote: env.remote, branch: "main" }, priority: 1 };
  fs.writeFileSync(path.join(seed, "portfolio.json"), JSON.stringify({ projects: [entry], hosts: { m: { projects: { portfolio: { lanes: 1 } } } } }));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "portfolio");
  git(seed, "push", "-q", "origin", "HEAD:main");
  // The checkout holds the portfolio; its remote never answers from here on.
  git(env.root, "clone", "-q", bare, path.join(env.root, "home-a", "portfolio"));
  const dead = await deadRemote(t);
  const runner = { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 };
  writeMachine(env, { runner, projects: [{ name: "portfolio", path: env.proj }] });
  lkOk(env, ["config", "set", "--machine", "m", "lanes", "1"]);
  makeLane(env, "s", ["--kind", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps: [done] }));
  process.env.FAKE_SCENARIO = scenario;
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  fs.writeFileSync(env.machine, JSON.stringify({ ...machine, portfolio: { remote: dead.url, branch: "main", root: path.join(env.root, "ws") } }));
  const id = lkOk(env, ["new", "task", "--title", "one", "--lane", "server"]);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  const spawned = worker(env);
  try {
    await waitFor(() => spawned.stdout().includes(`portfolio:s tick: finished ${id}`), "the task of the project portfolio to be worked", 60000);
    assert.ok(!spawned.stderr().includes(`lk run: portfolio: git fetch with origin (${dead.url})`), spawned.stderr());
  } finally {
    spawned.child.kill("SIGTERM");
  }
  const r = await spawned.done;
  assert.equal(r.status, 0, r.stderr);
});
