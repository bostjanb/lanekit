import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WAITING_EVERY_MS } from "../src/lock.mjs";
import { homeEnv, lk, lkSpawn, setup, waitFor } from "./helpers.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "lk.mjs");
const lockFile = (env, name = "heavy") => path.join(env.root, "home-a", "locks", name);
const logOf = (env) => path.join(env.root, "log.txt");
const lines = (env) => (fs.existsSync(logOf(env)) ? fs.readFileSync(logOf(env), "utf8").trim().split("\n") : []);
const sh = (env, script) => ["exclusive", "--", "sh", "-c", script.replaceAll("LOG", logOf(env))];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitingLineOf = (stderr) => waitFor(() => /waiting for .*\n/.test(stderr()), "the waiting line");
const exitOf = (child) => waitFor(() => child.exitCode !== null, "the waiter to exit");

// Holds the lock until release() kills the command out of its sleep, however slowly the other processes start.
async function hold(t, env) {
  const pidFile = `${logOf(env)}.pid`;
  const holder = lkSpawn(env, env.proj, sh(env, "sleep 600 & echo $! > LOG.pid; echo a1 >> LOG; wait; echo a2 >> LOG"));
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
    else holder.child.kill("SIGKILL");
  };
  t.after(release);
  await waitFor(() => lines(env).includes("a1"), "holder");
  return { ...holder, release };
}

function waiter(t, env, args) {
  const w = lkSpawn(env, env.proj, args);
  t.after(() => w.child.kill("SIGKILL"));
  return w;
}

test("a second lane waits for the first, says so once, and runs after it", async (t) => {
  const env = setup();
  const first = await hold(t, env);
  const second = waiter(t, env, sh(env, "echo b >> LOG"));
  await waitingLineOf(second.stderr);
  await sleep(1000); // several polls of the lock, so a repeated line would show
  assert.deepEqual(lines(env), ["a1"]);
  first.release();
  const r2 = await second.done;
  const r1 = await first.done;
  assert.equal(r1.status, 0);
  assert.equal(r2.status, 0);
  assert.deepEqual(lines(env), ["a1", "a2", "b"]);
  const waits = r2.stderr.trim().split("\n").filter((l) => l.startsWith("waiting for "));
  assert.equal(waits.length, 1);
  assert.match(waits[0], /^waiting for tester \(sh -c sleep 600 .*echo a2 >> .*log\.txt\) since \d{4}-\d\d-\d\dT/);
  assert.equal(fs.existsSync(lockFile(env)), false);
});

test("the exit code of the command is the exit code of lk exclusive, and the lock is released", () => {
  const env = setup();
  const r = lk(env, ["exclusive", "--", "sh", "-c", "exit 7"]);
  assert.equal(r.status, 7);
  assert.equal(fs.existsSync(lockFile(env)), false);
  assert.equal(lk(env, ["exclusive", "--", "sh", "-c", "echo hi"]).stdout, "hi\n");
  const missing = lk(env, ["exclusive", "--", "no-such-binary-here"]);
  assert.equal(missing.status, 127);
  assert.equal(fs.existsSync(lockFile(env)), false);
});

test("a lock whose holder died is taken over without waiting", async () => {
  const env = setup();
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  fs.mkdirSync(path.dirname(lockFile(env)), { recursive: true });
  fs.writeFileSync(lockFile(env), `${dead.stdout}\n${JSON.stringify({ actor: "ghost", command: "pnpm test", since: "2026-01-01T00:00:00.000Z" })}\n`);
  const r = lk(env, ["exclusive", "--", "echo", "taken"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "taken\n");
  assert.doesNotMatch(r.stderr, /waiting for/);
});

test("a holder killed without cleanup frees the lock for the next lane", async (t) => {
  const env = setup();
  const first = await hold(t, env);
  const pid = Number(fs.readFileSync(lockFile(env), "utf8").split("\n")[0]);
  const second = waiter(t, env, sh(env, "echo b >> LOG"));
  await waitingLineOf(second.stderr);
  assert.equal(second.child.exitCode, null);
  assert.deepEqual(lines(env), ["a1"]);
  process.kill(pid, "SIGKILL");
  await exitOf(second.child);
  const r2 = await second.done;
  assert.equal(r2.status, 0);
  assert.match(r2.stderr, /waiting for tester \(sh -c sleep 600/);
  assert.deepEqual(lines(env), ["a1", "b"]);
  first.release();
  await first.done;
});

test("--wait gives up with exit 2 and names the holder; another lock name does not block", async (t) => {
  const env = setup();
  const first = await hold(t, env);
  const r = lk(env, ["exclusive", "--wait", "1", "--", "echo", "never"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /gave up after 1s waiting for tester \(sh -c sleep 600/);
  assert.doesNotMatch(r.stdout, /never/);
  assert.equal(lk(env, ["exclusive", "--name", "other", "--", "echo", "free"]).stdout, "free\n");
  first.release();
  await first.done;
});

test("a command run through lk exclusive inside a held lock does not wait for itself", () => {
  const env = setup();
  const inner = `${process.execPath} ${BIN} exclusive -- echo nested`;
  const r = spawnSync(process.execPath, [BIN, "exclusive", "--wait", "2", "--", "sh", "-c", inner], { cwd: env.proj, env: homeEnv(env, "a"), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "nested\n");
});

test("usage errors", () => {
  const env = setup();
  assert.equal(lk(env, ["exclusive"]).status, 1);
  assert.match(lk(env, ["exclusive", "--wait", "soon", "--", "true"]).stderr, /--wait must be a number of seconds/);
  assert.match(lk(env, ["exclusive", "--name", "Bad Name", "--", "true"]).stderr, /--name must be lowercase/);
});

const gate = (env, home, command, prefixes) => `import { runCommands } from ${JSON.stringify(path.join(ROOT, "src", "shell.mjs"))};
runCommands([${JSON.stringify(command)}], ${JSON.stringify(env.proj)}, "a", "main", { home: ${JSON.stringify(home)}, actor: "m:b", prefixes: ${JSON.stringify(prefixes)} });`;

const gateArgs = (env, home, command, prefixes) => ["--input-type=module", "-e", gate(env, home, command, prefixes)];

test("a gate or precheck command that matches runner.heavy takes the machine lock automatically, one that does not matching never waits", async (t) => {
  const env = setup();
  const home = path.join(env.root, "home-a");
  const first = await hold(t, env);
  const free = spawnSync(process.execPath, gateArgs(env, home, `echo free >> ${logOf(env)}`, ["pnpm run test"]), { encoding: "utf8", timeout: 60000 });
  assert.equal(free.status, 0, free.stderr);
  assert.deepEqual(lines(env), ["a1", "free"]);
  const heavy = spawn(process.execPath, gateArgs(env, home, `echo heavy >> ${logOf(env)}`, ["echo heavy"]), { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => heavy.kill("SIGKILL"));
  let err = "";
  heavy.stderr.on("data", (d) => (err += d));
  const closed = new Promise((resolve) => heavy.on("close", resolve));
  await waitingLineOf(() => err);
  assert.deepEqual(lines(env), ["a1", "free"]);
  first.release();
  assert.equal(await closed, 0, err);
  assert.deepEqual(lines(env), ["a1", "free", "a2", "heavy"]);
  assert.match(err, /^waiting for tester \(sh -c sleep 600/);
  await first.done;
  assert.equal(fs.existsSync(lockFile(env)), false);
});

test("a gate that waits names the holder at once and again every time the interval has passed, a minute by default", async (t) => {
  assert.equal(WAITING_EVERY_MS, 60000);
  const env = setup();
  const home = path.join(env.root, "home-a");
  const first = await hold(t, env);
  const wait = (fn, opts) => {
    const script = `import { ${fn} } from ${JSON.stringify(path.join(ROOT, "src", "heavy.mjs"))}; (await ${fn}({ home: ${JSON.stringify(home)}, actor: "m:b", project: "demo", prefixes: ["echo"] }, "echo x"${opts})).release();`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    return { lines: () => err.trim().split("\n").filter((l) => l.startsWith("waiting for ")).length, closed: new Promise((resolve) => child.on("close", resolve)) };
  };
  const often = ["holdSync", "hold"].map((fn) => wait(fn, ", { everyMs: 600 }"));
  const minutely = ["holdSync", "hold"].map((fn) => wait(fn, ""));
  await waitFor(() => minutely.every((w) => w.lines() === 1) && often.every((w) => w.lines() >= 3), "three lines");
  assert.deepEqual(minutely.map((w) => w.lines()), [1, 1]);
  first.release();
  assert.deepEqual(await Promise.all([...often, ...minutely].map((w) => w.closed)), [0, 0, 0, 0]);
  await first.done;
});

test("a gate command inside a process that already holds the heavy lock does not wait for itself", async (t) => {
  const env = setup();
  const home = path.join(env.root, "home-a");
  const first = await hold(t, env);
  const r = spawnSync(process.execPath, gateArgs(env, home, `echo inside >> ${logOf(env)}`, ["echo inside"]), { encoding: "utf8", env: { ...process.env, LANEKIT_EXCLUSIVE_HELD: "other,heavy" }, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(env), ["a1", "inside"]);
  assert.doesNotMatch(r.stderr, /waiting for/);
  first.release();
  await first.done;
});
