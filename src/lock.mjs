import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Refused } from "./errors.mjs";

const POLL_MS = 250;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function quiet(fn) {
  try {
    return fn() || null;
  } catch {
    return null;
  }
}

const readProc = (p) => fs.readFileSync(p, "utf8").trim();
const linux = process.platform === "linux";
const darwin = process.platform === "darwin";
// macOS gives times in whole seconds only, so they match within this many seconds.
const SLACK = darwin ? 2 : 0;
const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= SLACK : a === b);

let boot;
// What tells this boot of the machine from the others: the boot id on Linux, null elsewhere.
// macOS has no boot id: its boot time (kern.boottime) moves when the wall clock is stepped, as
// after a wake, so a live holder would look like one from an earlier boot. There the start time
// alone decides; `ps` reports it in absolute time, which a step does not move.
export function bootId() {
  if (boot === undefined) boot = linux ? quiet(() => readProc("/proc/sys/kernel/random/boot_id")) : null;
  return boot;
}

// The own start on macOS, taken while the process is young: process.uptime() runs on the
// monotonic clock, which drifts from the wall clock by seconds over days.
const ownStart = darwin ? Math.floor(Date.now() / 1000 - process.uptime()) : null;

// Seconds since the epoch of a `ps -o lstart=` time that ps printed with TZ=UTC. Read as UTC,
// never as local time: local time repeats an hour when daylight saving time ends, so the same
// text would name two instants an hour apart.
export const lstartSeconds = (text) => {
  const t = Date.parse(`${text.trim()} UTC`);
  return Number.isFinite(t) ? t / 1000 : null;
};

// When the process `pid` started, a value that stays the same for its life, or null: clock
// ticks after boot on Linux, seconds since the epoch on macOS.
export function startOf(pid) {
  if (linux) {
    return quiet(() => {
      const stat = readProc(`/proc/${pid}/stat`);
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    });
  }
  if (darwin) {
    if (pid === process.pid) return ownStart;
    return quiet(() => {
      const lstart = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
      return lstartSeconds(lstart);
    });
  }
  return null;
}

// The process a Linux thread id belongs to, when `pid` is a thread and not a process.
function threadOf(pid) {
  if (!linux) return null;
  const tgid = quiet(() => Number(/^Tgid:\s*(\d+)$/m.exec(readProc(`/proc/${pid}/status`))[1]));
  return tgid && tgid !== pid ? tgid : null;
}

let self;
const selfIdentity = () => (self ??= Object.fromEntries(Object.entries({ boot: bootId(), start: startOf(process.pid) }).filter(([, v]) => v)));

// Why the lock of `holder` is stale, or null while its holder still runs.
function staleness(holder) {
  const { pid, info } = holder;
  if (!Number.isInteger(pid) || pid <= 0) return "it names no pid";
  if (!alive(pid)) return "that pid is not running";
  const thread = threadOf(pid);
  if (thread) return `that pid is now a thread of pid ${thread}`;
  const now = bootId();
  if (info?.boot && now && !same(info.boot, now)) return "it was taken before the last boot";
  if (info?.start) {
    const start = startOf(pid);
    if (start && !same(start, info.start)) return "that pid is now another process";
  }
  return null;
}

const holderName = ({ pid, info }) =>
  [`pid ${Number.isInteger(pid) && pid > 0 ? pid : "?"}`, info?.actor, info?.command, info?.since && `since ${info.since}`].filter(Boolean).join(", ");

// The lock `name` as its file says, { pid, info }, or null when there is none.
export function readLock(home, name) {
  try {
    return parse(fs.readFileSync(file(home, name), "utf8"));
  } catch {
    return null;
  }
}

// Whether two start times (startOf) are of one process; one that is not known decides nothing.
export const sameStart = (a, b) => a == null || b == null || same(a, b);

// The names of the lock files that hold a pid of `pids`.
export function locksOf(home, pids) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(home, "locks"));
  } catch {}
  return names.filter((name) => pids.has(readLock(home, name)?.pid)).sort();
}

// Removes the locks of the processes `pids` that have ended, and returns their names. A lock
// whose holder still runs stays.
export function freeLocks(home, pids) {
  return locksOf(home, pids).filter((name) => {
    const holder = readLock(home, name);
    if (!holder || !pids.has(holder.pid) || staleness(holder) === null) return false;
    fs.rmSync(file(home, name), { force: true });
    return true;
  });
}

export const takeoverLine = (name, holder, why) => `took over the stale lock ${name} of ${holderName(holder)}: ${why}`;

const logLine = (line) => process.stderr.write(`lk: ${line}\n`);

const file = (home, name) => path.join(home, "locks", name);

function parse(text) {
  const [first, ...rest] = text.split("\n");
  let info = null;
  try {
    info = rest.join("\n").trim() ? JSON.parse(rest.join("\n")) : null;
  } catch {}
  return { pid: Number(first.trim()), info };
}

export function tryLock(home, name, info = null, { log = logLine } = {}) {
  const target = file(home, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const record = { ...info, ...selfIdentity() };
  const body = Object.keys(record).length ? `${process.pid}\n${JSON.stringify(record)}\n` : String(process.pid);
  for (;;) {
    try {
      fs.writeFileSync(target, body, { flag: "wx" });
      return { release: () => fs.rmSync(target, { force: true }) };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let text;
    try {
      text = fs.readFileSync(target, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    const holder = parse(text);
    const why = staleness(holder);
    if (!why) return { holder };
    try {
      if (fs.readFileSync(target, "utf8") === text) {
        fs.rmSync(target, { force: true });
        log(takeoverLine(name, holder, why));
      }
    } catch {}
  }
}

// "laptop:a of demo (lk land)": the holder of a lock, with its project when the lock names one.
const whoOf = (holder) => `${[holder.info?.actor ?? `pid ${holder.pid}`, holder.info?.project].filter(Boolean).join(" of ")} (${holder.info?.command ?? "unknown command"})`;

export function takeLock(home, name, what, info = null) {
  const r = tryLock(home, name, info);
  if (r.release) return r.release;
  const who = r.holder.info?.command ? `: ${whoOf(r.holder)} since ${r.holder.info.since}` : "";
  throw new Refused(`another ${what} is running (pid ${r.holder.pid})${who}`);
}

// The landing lock of a project (SPEC 7 step 2): a second landing of the project is refused
// while one runs, a landing of another project is not. A project name is any non-empty
// string, so it is percent-encoded: a name with a slash is still one file name under locks/.
export const landLockName = (project) => `land-${encodeURIComponent(project)}.lock`;

export const takeLandLock = (home, project, actor) =>
  takeLock(home, landLockName(project), "landing", { actor, project, command: ["lk", ...process.argv.slice(2)].join(" "), since: new Date().toISOString() });

export const waitingLine = (holder) => `waiting for ${whoOf(holder)} since ${holder.info?.since ?? "unknown"}`;

// How often a landing that waits says so again.
export const WAITING_EVERY_MS = 60_000;

// Calls onWait with the holder at the first look that finds the lock held, then, with
// `everyMs`, each time that long has passed.
function teller(onWait, everyMs) {
  let next = 0;
  return (holder) => {
    if (Date.now() < next) return;
    next = everyMs ? Date.now() + everyMs : Infinity;
    onWait(holder);
  };
}

function timedOut(holder, waitSec) {
  return new Refused(`gave up after ${waitSec}s ${waitingLine(holder)}`);
}

// The first free lock among `names`, or the holder of the first one.
function tryAny(home, names, info) {
  let first = null;
  for (const name of [names].flat()) {
    const r = tryLock(home, name, info);
    if (r.release) return r;
    first ??= r;
  }
  return first;
}

export async function waitLock(home, name, { info, waitSec = null, onWait = () => {}, everyMs = null, between = () => {} }) {
  const end = waitSec === null ? Infinity : Date.now() + waitSec * 1000;
  const tell = teller(onWait, everyMs);
  for (;;) {
    const r = tryAny(home, name, info);
    if (r.release) return r.release;
    tell(r.holder);
    if (Date.now() >= end) throw timedOut(r.holder, waitSec);
    between();
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export function waitLockSync(home, name, { info, waitSec = null, onWait = () => {}, everyMs = null }) {
  const end = waitSec === null ? Infinity : Date.now() + waitSec * 1000;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const tell = teller(onWait, everyMs);
  for (;;) {
    const r = tryAny(home, name, info);
    if (r.release) return r.release;
    tell(r.holder);
    if (Date.now() >= end) throw timedOut(r.holder, waitSec);
    Atomics.wait(cell, 0, 0, POLL_MS);
  }
}
