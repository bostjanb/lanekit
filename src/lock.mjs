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

const file = (home, name) => path.join(home, "locks", name);

function parse(text) {
  const [first, ...rest] = text.split("\n");
  let info = null;
  try {
    info = rest.join("\n").trim() ? JSON.parse(rest.join("\n")) : null;
  } catch {}
  return { pid: Number(first.trim()), info };
}

export function tryLock(home, name, info = null) {
  const target = file(home, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (;;) {
    try {
      fs.writeFileSync(target, info ? `${process.pid}\n${JSON.stringify(info)}\n` : String(process.pid), { flag: "wx" });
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
    if (Number.isInteger(holder.pid) && holder.pid > 0 && alive(holder.pid)) return { holder };
    try {
      if (fs.readFileSync(target, "utf8") === text) fs.rmSync(target, { force: true });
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
