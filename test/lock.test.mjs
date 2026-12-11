import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bootId, freeLocks, locksOf, lstartSeconds, readLock, startOf, takeLandLock, tryLock, waitLock, waitingLine } from "../src/lock.mjs";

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

const darwin = process.platform === "darwin";

test("a lock whose boot id differs is stale", { skip: !bootId() && "no boot id on this platform" }, () => {
  const dir = home();
  plant(dir, process.pid, { actor: "server:a", boot: bootId() + 10, start: startOf(process.pid) ?? undefined });
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${process.pid}, server:a: it was taken before the last boot`]);
});

test("a lock whose start is earlier than the pid's by more than the slack is stale", { skip: !startOf(process.pid) && "no process start time on this platform" }, () => {
  const dir = home();
  plant(dir, process.pid, { actor: "server:a", boot: bootId() ?? undefined, start: startOf(process.pid) - 10 });
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, [`took over the stale lock demo.lock of pid ${process.pid}, server:a: that pid is now another process`]);
});

test("on macOS a lock whose start is within the 2 s slack is held", { skip: !darwin && "times are exact on this platform" }, () => {
  const dir = home();
  plant(dir, process.pid, { actor: "server:a", start: startOf(process.pid) + 2 });
  const r = attempt(dir);
  assert.equal(r.release, undefined);
  assert.deepEqual(r.lines, []);
});

test("on macOS a lock whose boot time moved with a clock step is held while its start matches", { skip: !darwin && "the boot id is exact on this platform" }, () => {
  const dir = home();
  // The boot time from the wall clock and the uptime, as an older lk recorded it, 30 s before a clock step.
  const bootBeforeStep = Math.round(Date.now() / 1000 - os.uptime()) - 30;
  plant(dir, process.pid, { actor: "server:a", boot: bootBeforeStep, start: startOf(process.pid) });
  const r = attempt(dir);
  assert.equal(r.release, undefined);
  assert.deepEqual(r.lines, []);
});

test("on macOS a lock records no boot time, only the start", { skip: !darwin && "not macOS" }, () => {
  const dir = home();
  const r = tryLock(dir, "demo.lock", { actor: "laptop:a" });
  const info = JSON.parse(fs.readFileSync(lockPath(dir), "utf8").split("\n")[1]);
  r.release();
  assert.equal(info.boot, undefined);
  assert.equal(info.start, startOf(process.pid));
});

test("a holder that takes its first lock long after it started records the start other processes see", async () => {
  const dir = home();
  const lock = new URL("../src/lock.mjs", import.meta.url).href;
  // The monotonic clock behind process.uptime() falls 5 s behind the wall clock before the lock is taken.
  const script = `const { tryLock } = await import(${JSON.stringify(lock)}); const uptime = process.uptime; process.uptime = () => uptime() - 5; tryLock(${JSON.stringify(dir)}, "demo.lock", { actor: "server:b" }); process.stdout.write("held"); setTimeout(() => {}, 30000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const info = JSON.parse(fs.readFileSync(lockPath(dir), "utf8").split("\n")[1]);
    const seen = startOf(child.pid);
    if (seen) assert.ok(Math.abs(info.start - seen) <= (darwin ? 2 : 0), `recorded start ${info.start}, seen ${seen}`);
    const r = attempt(dir);
    assert.equal(r.release, undefined);
    assert.equal(r.holder.pid, child.pid);
    assert.deepEqual(r.lines, []);
  } finally {
    child.kill("SIGKILL");
  }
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

test("freeing the locks of processes removes those of the ended ones, not of a running one or of another process", () => {
  const dir = home();
  const gone = deadPid();
  plant(dir, gone, null, "heavy");
  plant(dir, gone, { actor: "laptop:a" }, "land-demo.lock");
  plant(dir, process.pid, null, "mine.lock");
  plant(dir, process.ppid, null, "theirs.lock");
  assert.deepEqual(locksOf(dir, new Set([gone, process.pid])), ["heavy", "land-demo.lock", "mine.lock"]);
  assert.deepEqual(freeLocks(dir, new Set([gone, process.pid])), ["heavy", "land-demo.lock"]);
  assert.deepEqual(fs.readdirSync(path.join(dir, "locks")).sort(), ["mine.lock", "theirs.lock"]);
  assert.deepEqual(freeLocks(home(), new Set([gone])), []);
  assert.equal(readLock(dir, "none"), null);
});

test("the waiting line names the actor, the project and the command, and what it does not know", () => {
  assert.equal(waitingLine({ pid: 7, info: { actor: "laptop:a", project: "demo", command: "pnpm test", since: "T" } }), "waiting for laptop:a of demo (pnpm test) since T");
  assert.equal(waitingLine({ pid: 7, info: { actor: "laptop:a", command: "pnpm test", since: "T" } }), "waiting for laptop:a (pnpm test) since T");
  assert.equal(waitingLine({ pid: 7, info: null }), "waiting for pid 7 (unknown command) since unknown");
});

test("a wait tells its holder once, or again every everyMs", async () => {
  for (const [everyMs, atLeast, atMost] of [[null, 1, 1], [300, 2, 5]]) {
    const dir = home();
    plant(dir, process.pid, null);
    let told = 0;
    setTimeout(() => fs.rmSync(lockPath(dir)), 1200);
    (await waitLock(dir, "demo.lock", { info: null, everyMs, onWait: () => (told += 1) }))();
    assert.ok(told >= atLeast && told <= atMost, `${everyMs}: told ${told} times`);
  }
});

test("a landing lock of a dead process is taken over and names its project", () => {
  const dir = home();
  plant(dir, deadPid(), null, "land-demo.lock");
  const release = takeLandLock(dir, "demo", "laptop:a");
  assert.equal(readLock(dir, "land-demo.lock").info.project, "demo");
  assert.throws(() => takeLandLock(dir, "demo", "laptop:b"), new RegExp(`another landing is running \\(pid ${process.pid}\\): laptop:a of demo `));
  release();
});

test("a lock without a pid is taken over", () => {
  const dir = home();
  plant(dir, "", null);
  const r = attempt(dir);
  assert.equal(typeof r.release, "function");
  assert.deepEqual(r.lines, ["took over the stale lock demo.lock of pid ?: it names no pid"]);
});

test("a ps start time in the hour repeated when daylight saving time ends is read the same in every zone", () => {
  const lock = new URL("../src/lock.mjs", import.meta.url).href;
  const script = `const { lstartSeconds } = await import(${JSON.stringify(lock)}); process.stdout.write(String(lstartSeconds("Sun Nov  1 01:30:00 2026\\n")));`;
  for (const TZ of ["UTC", "America/New_York", "Europe/Berlin"]) {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TZ } });
    assert.equal(r.stdout, String(Date.UTC(2026, 10, 1, 1, 30) / 1000), `TZ=${TZ}`);
  }
  assert.equal(lstartSeconds("garbage"), null);
});

test("on macOS another lk running in a zone with daylight saving time sees the start a holder records for itself", { skip: !darwin && "not macOS" }, async () => {
  const lock = new URL("../src/lock.mjs", import.meta.url).href;
  const holder = `const { startOf } = await import(${JSON.stringify(lock)}); process.stdout.write(String(startOf(process.pid))); setTimeout(() => {}, 30000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", holder], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const own = Number(await new Promise((resolve) => child.stdout.once("data", resolve)));
    // The zone that matters is the one of the process that runs ps, so the observer runs in one
    // that is never UTC, whatever the zone of the test runner.
    const observer = `const { startOf } = await import(${JSON.stringify(lock)}); process.stdout.write(String(startOf(${child.pid})));`;
    for (const TZ of ["America/New_York", "Asia/Tokyo"]) {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", observer], { encoding: "utf8", env: { ...process.env, TZ } });
      const seen = Number(r.stdout);
      assert.ok(Math.abs(seen - own) <= 2, `TZ=${TZ}: own ${own}, seen ${r.stdout}`);
    }
  } finally {
    child.kill("SIGKILL");
  }
});
