import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { UsageError } from "../src/errors.mjs";
import { GitTimeout, git as gitRun, gitTry, gitTryAsync, networkTimeoutMs, removeStaleLock } from "../src/git.mjs";
import { createStore } from "../src/store.mjs";
import { commitIn, git, setup, waitFor } from "./helpers.mjs";

// A git:// server that takes the connection and never answers. The kernel accepts it even
// while a synchronous git call blocks this process.
// Pass sockets to count the connections it took.
async function deadRemote(t, sockets = []) {
  const server = net.createServer((s) => sockets.push(s));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return `git://127.0.0.1:${server.address().port}/demo.git`;
}

// Sets environment variables for one test. The value from before the test's first change of a
// variable comes back after the test, however often the test changes it.
const saved = new WeakMap();

function withEnv(t, vars) {
  if (!saved.has(t)) {
    const before = new Map();
    saved.set(t, before);
    t.after(() => {
      for (const [k, v] of before) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
  }
  const before = saved.get(t);
  for (const [k, v] of Object.entries(vars)) {
    if (!before.has(k)) before.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

// An ssh on PATH that writes its arguments to a file and then hangs or fails.
function fakeSsh(env, { hang }) {
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(env.root, "ssh-args");
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\necho "$@" >> '${log}'\n${hang ? "exec sleep 600" : "exit 1"}\n`, { mode: 0o755 });
  return { bin, log };
}

test("a fetch from a remote that never answers fails within the time limit and names the remote", async (t) => {
  const env = setup({ init: false });
  const url = await deadRemote(t);
  const repo = path.join(env.root, "repo");
  git(env.root, "init", "-q", repo);
  git(repo, "remote", "add", "origin", url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  const started = Date.now();
  assert.throws(
    () => gitRun(["fetch", "--quiet", "origin"], { cwd: repo }),
    (e) => e instanceof GitTimeout && e.message === `git fetch with origin (${url}) did not finish within 1 s (raise LANEKIT_GIT_TIMEOUT_SEC for a large transfer)`,
  );
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("the time limit message leaves out the user and password of a remote URL", async (t) => {
  const env = setup({ init: false });
  const port = new URL(await deadRemote(t)).port;
  const secret = `http://user:token@127.0.0.1:${port}/demo.git`;
  const shown = `http://127.0.0.1:${port}/demo.git`;
  const repo = path.join(env.root, "repo");
  git(env.root, "init", "-q", repo);
  git(repo, "remote", "add", "origin", secret);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1", GIT_TERMINAL_PROMPT: "0" });
  const fetched = gitTry(["fetch", "--quiet", "origin"], { cwd: repo });
  assert.equal(fetched.timedOut, true);
  assert.ok(fetched.stderr.startsWith(`git fetch with origin (${shown}) did not finish within 1 s`), fetched.stderr);
  const listed = gitTry(["ls-remote", secret], { cwd: repo });
  assert.equal(listed.timedOut, true);
  assert.ok(listed.stderr.startsWith(`git ls-remote with ${shown} did not finish within 1 s`), listed.stderr);
  for (const r of [fetched, listed]) assert.ok(!r.stderr.includes("token"), r.stderr);
});

test("push and ls-remote have the time limit too; local commands have none", async (t) => {
  const env = setup({ init: false });
  const url = await deadRemote(t);
  const repo = path.join(env.root, "repo");
  git(env.root, "init", "-q", repo);
  git(repo, "remote", "add", "origin", url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  const listed = gitTry(["ls-remote", url], { cwd: repo });
  assert.equal(listed.timedOut, true);
  assert.notEqual(listed.code, 0);
  assert.ok(listed.stderr.startsWith(`git ls-remote with ${url} did not finish within 1 s`), listed.stderr);
  git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  assert.throws(() => gitRun(["push", "origin", "HEAD:refs/heads/main"], { cwd: repo }), GitTimeout);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "0.001" });
  assert.equal(gitTry(["rev-parse", "HEAD"], { cwd: repo }).code, 0);
});

test("a hung ssh under git does not outlast the time limit; a clone gets ten times the limit", (t) => {
  const env = setup({ init: false });
  const { bin } = fakeSsh(env, { hang: true });
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "0.2", PATH: `${bin}:${process.env.PATH}`, HOME: env.root });
  let started = Date.now();
  assert.throws(
    () => gitRun(["ls-remote", "ssh://server/demo.git"]),
    (e) => e instanceof GitTimeout && e.message.startsWith("git ls-remote with ssh://server/demo.git did not finish within 0.2 s"),
  );
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  started = Date.now();
  assert.throws(
    () => gitRun(["clone", "--quiet", "--branch", "main", "ssh://server/demo.git", path.join(env.root, "clone")]),
    (e) => e instanceof GitTimeout && e.message.startsWith("git clone with ssh://server/demo.git did not finish within 2 s"),
  );
  const took = Date.now() - started;
  assert.ok(took >= 1900 && took < 5000, `took ${took} ms`);
});

test("LANEKIT_GIT_TIMEOUT_SEC that is not a number of seconds, 0 or more, is refused", (t) => {
  const env = setup({ init: false });
  const repo = path.join(env.root, "repo");
  git(env.root, "init", "-q", repo);
  for (const bad of ["-1", "abc", "1e3", "Infinity"]) {
    withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: bad });
    assert.throws(
      () => gitTry(["fetch", "--quiet", "origin"], { cwd: repo }),
      (e) => e instanceof UsageError && e.message === `LANEKIT_GIT_TIMEOUT_SEC must be a number of seconds, 0 or more, not "${bad}"`,
    );
  }
  for (const [value, ms] of [[undefined, 120_000], ["", 120_000], ["0", 0], [" 30 ", 30_000], ["1.5", 1500], ["0.0004", 1], ["2.007", 2007]]) {
    withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: value });
    assert.equal(networkTimeoutMs(), ms, String(value));
  }
});

test("ssh gets keepalives and a connect timeout unless the user's ssh config sets them", (t) => {
  const env = setup({ init: false });
  const { bin, log } = fakeSsh(env, { hang: false });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, HOME: env.root, GIT_SSH_COMMAND: undefined, GIT_SSH: undefined });
  const args = () => {
    const text = fs.readFileSync(log, "utf8");
    fs.rmSync(log);
    return text;
  };
  assert.notEqual(gitTry(["ls-remote", "ssh://server/demo.git"]).code, 0);
  assert.match(args(), /-o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ConnectTimeout=20 /);

  fs.mkdirSync(path.join(env.root, ".ssh"));
  fs.writeFileSync(path.join(env.root, ".ssh", "config"), "Host server\n  serveraliveinterval 30\n");
  gitTry(["ls-remote", "ssh://server/demo.git"]);
  const seen = args();
  assert.doesNotMatch(seen, /ServerAliveInterval/);
  assert.match(seen, /-o ServerAliveCountMax=4 -o ConnectTimeout=20 /);

  const own = path.join(env.root, "own");
  git(env.root, "init", "-q", own);
  git(own, "config", "core.sshCommand", "ssh -o BatchMode=yes");
  gitTry(["ls-remote", "ssh://server/demo.git"], { cwd: own });
  assert.doesNotMatch(args(), /ServerAlive|ConnectTimeout/);

  withEnv(t, { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
  gitTry(["ls-remote", "ssh://server/demo.git"]);
  assert.doesNotMatch(args(), /ServerAlive|ConnectTimeout/);
});

test("a store sync whose fetch runs out of time fails with one line that names the remote", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  store.sync();
  const url = await deadRemote(t);
  git(store.dir, "remote", "set-url", "origin", url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1", LANEKIT_SLOW_SYNC_SEC: "0" });
  const said = [];
  const error = console.error;
  console.error = (...a) => said.push(a.join(" "));
  try {
    assert.throws(
      () => store.sync(),
      (e) => e instanceof GitTimeout && !e.message.includes("\n") && e.message.includes(url),
    );
  } finally {
    console.error = error;
  }
  assert.deepEqual(said, []);
});

test("a store clone from a remote that never answers fails with the clone line and leaves no store directory", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const url = await deadRemote(t);
  project.store.remote = url;
  // A home with no store checkout yet, so the sync starts with a clone.
  const store = createStore(project, path.join(env.root, "home-new"));
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "0.1", LANEKIT_SLOW_SYNC_SEC: "0" });
  const started = Date.now();
  assert.throws(
    () => store.sync(),
    (e) => e instanceof GitTimeout && !e.message.includes("\n") && e.message.startsWith(`git clone with ${url} did not finish within 1 s`),
  );
  const took = Date.now() - started;
  assert.ok(took < 2500, `took ${took} ms`);
  assert.equal(fs.existsSync(store.dir), false);
});

test("a store write whose push runs out of time says the change may not be out and keeps the store in step", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  store.sync();
  const before = git(store.dir, "rev-parse", "HEAD").trim();
  const url = await deadRemote(t);
  git(store.dir, "remote", "set-url", "--push", "origin", url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1" });
  assert.throws(
    () => store.write(() => ({ writes: { "demo.txt": "one\n" }, message: "demo", result: null })),
    (e) => e instanceof GitTimeout && e.message.includes(`git push with origin (${url}) did not finish within 1 s`) && e.message.endsWith("the change may not have been published, check and run again"),
  );
  assert.equal(git(store.dir, "rev-parse", "HEAD").trim(), before);
  assert.equal(git(store.dir, "status", "--porcelain"), "");
});

test("a store sync whose push runs out of time fails after one push instead of retrying", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  store.sync();
  git(store.dir, "commit", "-q", "--allow-empty", "-m", "pending");
  const sockets = [];
  const url = await deadRemote(t, sockets);
  git(store.dir, "remote", "set-url", "--push", "origin", url);
  withEnv(t, { LANEKIT_GIT_TIMEOUT_SEC: "1", LANEKIT_SLOW_SYNC_SEC: "0" });
  const started = Date.now();
  assert.throws(
    () => store.sync(),
    (e) => e instanceof GitTimeout && e.message.startsWith(`git push with origin (${url}) did not finish within 1 s`),
  );
  const took = Date.now() - started;
  assert.ok(took < 2500, `took ${took} ms`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(sockets.length, 1);
});

// A repository with one commit and a lock file `name` that is `ageSec` old.
function lockedRepo(name, { ageSec = 120 } = {}) {
  const env = setup();
  const dir = path.join(env.root, "repo");
  git(env.root, "init", "-q", "-b", "main", dir);
  commitIn(dir, "one.txt");
  const lock = path.join(dir, ".git", name);
  const relock = (age) => {
    fs.writeFileSync(lock, "");
    const at = Date.now() / 1000 - age;
    fs.utimesSync(lock, at, at);
  };
  relock(ageSec);
  return { env, dir, lock, relock };
}

// What this process writes to standard error during `fn`, in lines.
async function stderrOf(t, fn) {
  const lines = [];
  const m = t.mock.method(process.stderr, "write", (text) => (lines.push(...String(text).trim().split("\n")), true));
  try {
    await fn();
  } finally {
    m.mock.restore();
  }
  return lines;
}

for (const name of ["index.lock", "HEAD.lock"]) {
  test(`a stale ${name} of a process that is gone is removed with one line and the command runs`, async (t) => {
    for (const run of [gitTry, gitTryAsync]) {
      const w = lockedRepo(name);
      let r;
      const said = await stderrOf(t, async () => (r = await run(["checkout", "--quiet", "--detach"], { cwd: w.dir })));
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(said, [`lk: removed the stale git lock ${fs.realpathSync(path.dirname(w.lock))}/${name}: no git process works in that repository`]);
      assert.equal(fs.existsSync(w.lock), false);
    }
  });

  test(`a ${name} is left alone while a git process works in the repository, and while it is young`, async (t) => {
    const w = lockedRepo(name);
    const live = spawn("git", ["cat-file", "--batch"], { cwd: w.dir, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => live.kill("SIGKILL"));
    live.stdin.write("HEAD\n");
    await new Promise((resolve) => live.stdout.once("data", resolve));
    const args = ["checkout", "--quiet", "--detach"];
    const held = gitTry(args, { cwd: w.dir });
    assert.notEqual(held.code, 0);
    assert.match(held.stderr, /File exists/);
    assert.equal(fs.existsSync(w.lock), true);
    live.stdin.end();
    await new Promise((resolve) => live.on("exit", resolve));
    w.relock(5);
    assert.notEqual(gitTry(args, { cwd: w.dir }).code, 0);
    assert.equal(fs.existsSync(w.lock), true);
    w.relock(120);
    assert.equal(gitTry(args, { cwd: w.dir }).code, 0);
  });
}

test("a stale lock is looked at again after the wait: a git that worked in the repository at the first look has ended", async (t) => {
  const w = lockedRepo("index.lock");
  const live = spawn("git", ["cat-file", "--batch"], { cwd: w.dir, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => live.kill("SIGKILL"));
  live.stdin.write("HEAD\n");
  await new Promise((resolve) => live.stdout.once("data", resolve));
  setTimeout(() => live.kill("SIGKILL"), 1000);
  let r;
  const said = await stderrOf(t, async () => (r = await gitTryAsync(["checkout", "--quiet", "--detach"], { cwd: w.dir })));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(w.lock), false);
  assert.equal(said.filter((l) => l.startsWith("lk: removed the stale git lock ")).length, 1, said.join("\n"));
});

test("a git whose folder cannot be read counts as at work while its pid stays, and not once it ends", async (t) => {
  const w = lockedRepo("index.lock");
  // A process that has ended and waits for its parent: its pid is there, its folder is not.
  const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 600"], { cwd: w.dir, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => parent.kill("SIGKILL"));
  const ended = Number(await new Promise((resolve) => parent.stdout.once("data", (d) => resolve(String(d).trim()))));
  await new Promise((resolve) => setTimeout(resolve, 300));
  // A ps that lists it as a git of this user, and when asked to, ends its parent a moment after it was listed.
  const bin = path.join(w.env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "ps"),
    `#!/bin/sh\ncase "$1" in\n-axo) echo " ${ended} ${process.getuid()} S git"; if [ -n "$END_PARENT" ]; then (sleep 0.1; kill -9 ${parent.pid}) >/dev/null 2>&1 & fi ;;\n*) echo " ${ended} git status" ;;\nesac\n`,
    { mode: 0o755 },
  );
  withEnv(t, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(removeStaleLock(w.lock, w.dir), false);
  assert.equal(fs.existsSync(w.lock), true);
  withEnv(t, { END_PARENT: "1" });
  await stderrOf(t, () => assert.equal(removeStaleLock(w.lock, w.dir), true));
  assert.equal(fs.existsSync(w.lock), false);
});

test("a git command waits a short time for a lock that another git takes away", async () => {
  const w = lockedRepo("index.lock", { ageSec: 0 });
  setTimeout(() => fs.rmSync(w.lock), 500);
  assert.equal((await gitTryAsync(["reset", "--quiet", "--hard", "HEAD"], { cwd: w.dir })).code, 0);
});

test("a lock file in another repository, as of a remote on this machine, is not touched", async () => {
  const w = lockedRepo("index.lock");
  const remote = path.join(w.env.root, "elsewhere.git");
  fs.rmSync(w.lock);
  git(w.env.root, "init", "-q", "--bare", "-b", "main", remote);
  git(w.dir, "push", "-q", remote, "HEAD:refs/heads/main");
  const lock = path.join(remote, "refs", "heads", "main.lock");
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, 1, 1);
  commitIn(w.dir, "two.txt");
  const r = gitTry(["push", remote, "HEAD:refs/heads/main"], { cwd: w.dir });
  assert.notEqual(r.code, 0);
  assert.equal(fs.existsSync(lock), true);
});

test("a store sync repairs a stale HEAD.lock in the store checkout", async (t) => {
  const env = setup();
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, "home-a"));
  store.sync();
  fs.writeFileSync(path.join(store.dir, "note.txt"), "x\n");
  const lock = path.join(store.dir, ".git", "HEAD.lock");
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, 1, 1);
  const said = await stderrOf(t, () => store.sync());
  assert.equal(said.filter((l) => l.startsWith("lk: removed the stale git lock ")).length, 1, said.join("\n"));
  assert.equal(fs.existsSync(lock), false);
  assert.equal(git(store.dir, "log", "-1", "--format=%s").trim(), "edit: manual changes");
  assert.equal(git(env.remote, "rev-parse", "main").trim(), git(store.dir, "rev-parse", "HEAD").trim());
});
