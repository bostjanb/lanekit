import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bootId, startOf, tryLock } from "../src/lock.mjs";

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "lk-lock-"));
const lockPath = (dir, name = "demo.lock") => path.join(dir, "locks", name);

function plant(dir, pid, info, name = "demo.lock") {
  fs.mkdirSync(path.dirname(lockPath(dir, name)), { recursive: true });
  fs.writeFileSync(lockPath(dir, name), info ? `${pid}\n${JSON.stringify(info)}\n` : String(pid));
}

function attempt(dir, name = "demo.lock") {
  const lines = [];
  const r = tryLock(dir, name, { actor: "laptop:a", command: "lk run" }, { log: (line) => lines.push(line) });
  r.release?.();
  return { ...r, lines };
}

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("a lock records the boot id and the start time of its holder beside the pid", () => {
  const dir = home();
  const r = tryLock(dir, "demo.lock", { actor: "laptop:a" });
  const [pid, json] = fs.readFileSync(lockPath(dir), "utf8").split("\n");
  assert.equal(Number(pid), process.pid);
  const info = JSON.parse(json);
  assert.equal(info.actor, "laptop:a");
  if (bootId()) assert.equal(info.boot, bootId());
  if (startOf(process.pid)) assert.equal(info.start, startOf(process.pid));
  r.release();
});

test("a lock of a running holder from this boot is held", () => {
  const dir = home();
  plant(dir, process.pid, { actor: "sam", command: "lk land", boot: bootId() ?? undefined, start: startOf(process.pid) ?? undefined });
  const r = attempt(dir);
  assert.equal(r.release, undefined);
  assert.equal(r.holder.pid, process.pid);
  assert.deepEqual(r.lines, []);
});

test("a lock another running process took is held", async () => {
  const dir = home();
  const lock = new URL("../src/lock.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const { tryLock } = await import(${JSON.stringify(lock)}); tryLock(${JSON.stringify(dir)}, "demo.lock", { actor: "server:b" }); process.stdout.write("held"); setTimeout(() => {}, 30000);`], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const r = attempt(dir);
    assert.equal(r.release, undefined);
    assert.equal(r.holder.pid, child.pid);
    assert.deepEqual(r.lines, []);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a lock holding only a live pid is held as before", () => {
  const dir = home();
  plant(dir, process.pid, null);
  assert.equal(attempt(dir).release, undefined);
});

test("a lock whose holder died is taken over with one line naming the old holder", () => {
  const dir = home();
  const dead = deadPid();
  plant(dir, dead, { actor: "server:b", command: "lk run", since: "2026-01-01T00:00:00.000Z" });
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${dead}, server:b, lk run, since 2026-01-01T00:00:00.000Z: that pid is not running`]);
});

test("a lock taken in another boot is stale although its pid runs now", { skip: !bootId() && "no boot id on this platform" }, () => {
  const dir = home();
  plant(dir, process.pid, { actor: "server:a", command: "lk run", boot: "an-earlier-boot", start: startOf(process.pid) });
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${process.pid}, server:a, lk run: it was taken before the last boot`]);
  assert.equal(fs.existsSync(lockPath(dir)), false);
});

test("a lock whose pid is now another process is stale", { skip: !startOf(process.pid) && "no process start time on this platform" }, () => {
  const dir = home();
  plant(dir, process.pid, { actor: "server:a", boot: bootId() ?? undefined, start: "an-earlier-start" });
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${process.pid}, server:a: that pid is now another process`]);
});

const threadId = () => {
  if (process.platform !== "linux") return null;
  return fs.readdirSync("/proc/self/task").map(Number).find((tid) => tid !== process.pid) ?? null;
};

test("a lock whose pid is now a thread of another process is stale", { skip: !threadId() && "thread ids are not pids on this platform" }, () => {
  const dir = home();
  const tid = threadId();
  plant(dir, tid, null);
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${tid}: that pid is now a thread of pid ${process.pid}`]);
});

test("a lock without a pid is taken over", () => {
  const dir = home();
  plant(dir, "", null);
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, ["took over the stale lock demo.lock of pid ?: it names no pid"]);
});
