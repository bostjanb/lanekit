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
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } }).trim();

let boot;
// An id that changes with every boot of the machine, or null where none is known.
export function bootId() {
  if (boot === undefined) {
    if (process.platform === "linux") boot = quiet(() => readProc("/proc/sys/kernel/random/boot_id"));
    else if (process.platform === "darwin") boot = quiet(() => run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]));
    else boot = null;
  }
  return boot;
}

// When the process `pid` started, as an opaque string that stays the same for its life, or null.
export function startOf(pid) {
  if (process.platform === "linux") {
    return quiet(() => {
      const stat = readProc(`/proc/${pid}/stat`);
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    });
  }
  if (process.platform === "darwin") return quiet(() => run("/bin/ps", ["-o", "lstart=", "-p", String(pid)]));
  return null;
}

// The process a Linux thread id belongs to, when `pid` is a thread and not a process.
function threadOf(pid) {
  if (process.platform !== "linux") return null;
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
  if (info?.boot && now && info.boot !== now) return "it was taken before the last boot";
  if (info?.start) {
    const start = startOf(pid);
    if (start && start !== info.start) return "that pid is now another process";
  }
  return null;
}

const holderName = ({ pid, info }) =>
  [`pid ${Number.isInteger(pid) && pid > 0 ? pid : "?"}`, info?.actor, info?.command, info?.since && `since ${info.since}`].filter(Boolean).join(", ");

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

export function takeLock(home, name, what) {
  const r = tryLock(home, name);
  if (r.release) return r.release;
  throw new Refused(`another ${what} is running (pid ${r.holder.pid})`);
}

export const waitingLine = (holder) => `waiting for ${holder.info?.actor ?? `pid ${holder.pid}`} (${holder.info?.command ?? "unknown command"}) since ${holder.info?.since ?? "unknown"}`;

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

export async function waitLock(home, name, { info, waitSec = null, onWait = () => {}, between = () => {} }) {
  const end = waitSec === null ? Infinity : Date.now() + waitSec * 1000;
  let told = false;
  for (;;) {
    const r = tryAny(home, name, info);
    if (r.release) return r.release;
    if (!told) onWait(r.holder);
    told = true;
    if (Date.now() >= end) throw timedOut(r.holder, waitSec);
    between();
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export function waitLockSync(home, name, { info, waitSec = null, onWait = () => {} }) {
  const end = waitSec === null ? Infinity : Date.now() + waitSec * 1000;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  let told = false;
  for (;;) {
    const r = tryAny(home, name, info);
    if (r.release) return r.release;
    if (!told) onWait(r.holder);
    told = true;
    if (Date.now() >= end) throw timedOut(r.holder, waitSec);
    Atomics.wait(cell, 0, 0, POLL_MS);
  }
}
