import fs from "node:fs";
import path from "node:path";
import { UsageError } from "./errors.mjs";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DIR = "activity";
export const STALE_INTERVALS = 3;

export function activityFile(machineName, laneName) {
  for (const n of [machineName, laneName]) if (!NAME.test(n ?? "")) throw new UsageError(`invalid machine or lane name ${n}`);
  return `${DIR}/${machineName}/${laneName}.json`;
}

function parse(text) {
  const json = JSON.parse(text);
  if (json === null || typeof json !== "object" || typeof json.activity !== "string") return null;
  const t = (v) => (Number.isFinite(Date.parse(v ?? "")) ? v : null);
  const sec = Number.isFinite(json.heartbeatSec) && json.heartbeatSec > 0 ? json.heartbeatSec : null;
  return { activity: json.activity, since: t(json.since), heartbeat: t(json.heartbeat), heartbeatSec: sec };
}

export function readActivity(storeDir, machineName, laneName) {
  try {
    return parse(fs.readFileSync(path.join(storeDir, activityFile(machineName, laneName)), "utf8"));
  } catch (e) {
    if (e instanceof UsageError) throw e;
    return null;
  }
}

export function readActivities(storeDir) {
  const out = [];
  const base = path.join(storeDir, DIR);
  let machines = [];
  try {
    machines = fs.readdirSync(base).filter((m) => NAME.test(m)).sort();
  } catch {
    return out;
  }
  for (const machine of machines) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(base, machine)).filter((n) => n.endsWith(".json") && NAME.test(n.slice(0, -5))).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const rec = parse(fs.readFileSync(path.join(base, machine, name), "utf8"));
        if (rec) out.push({ machine, lane: name.slice(0, -5), ...rec });
      } catch {}
    }
  }
  return out;
}

// Records of this machine's lanes that are no longer registered are ignored; another machine
// deletes its own record when it removes the lane.
export function liveActivities(storeDir, machine, project) {
  const mine = new Set(machine.lanes.filter((l) => l.project === project).map((l) => l.name));
  return readActivities(storeDir).filter((a) => a.machine !== machine.machine || mine.has(a.lane));
}

export function heartbeatStale(a, now) {
  if (a.heartbeatSec === null || a.heartbeat === null) return false;
  return now.getTime() - Date.parse(a.heartbeat) > STALE_INTERVALS * a.heartbeatSec * 1000;
}

function laneOf(actor) {
  const i = actor.indexOf(":");
  return i < 0 ? null : { machine: actor.slice(0, i), lane: actor.slice(i + 1) };
}

// The writes that record `activity` for the lane of `actor`. `heartbeatSec` is the interval
// the writer promises to keep (the runner); null means no heartbeat follows (a command by
// hand). With `force` false nothing is written when the activity is unchanged and the last
// heartbeat is younger than the interval.
export function activityWrites(storeDir, actor, activity, { heartbeatSec = null, force = true, now = new Date() } = {}) {
  const at = laneOf(actor);
  if (!at || !NAME.test(at.machine) || !NAME.test(at.lane)) return {};
  const file = activityFile(at.machine, at.lane);
  const old = readActivity(storeDir, at.machine, at.lane);
  const same = old !== null && old.activity === activity && old.heartbeatSec === heartbeatSec;
  if (!force && same) {
    const age = old.heartbeat === null ? Infinity : now.getTime() - Date.parse(old.heartbeat);
    if (heartbeatSec === null || age < heartbeatSec * 1000) return {};
  }
  const rec = { activity, since: same && old.since ? old.since : now.toISOString(), heartbeat: now.toISOString(), heartbeatSec };
  return { [file]: `${JSON.stringify(rec, null, 2)}\n` };
}

export function activityOf(storeDir, actor) {
  const at = laneOf(actor);
  if (!at || !NAME.test(at.machine) || !NAME.test(at.lane)) return null;
  return readActivity(storeDir, at.machine, at.lane)?.activity ?? null;
}

// Record an activity in a store commit of its own, only when something changed or the
// heartbeat is due.
export function setActivity(store, actor, activity, opts = {}) {
  const writes = activityWrites(store.dir, actor, activity, { ...opts, force: false });
  if (!Object.keys(writes).length) return false;
  store.write(() => ({ writes, message: `activity(${actor}): ${activity}`, result: null }));
  return true;
}

// Record an activity in the next store write the command makes anyway.
// `when(state)` decides, with the state the write sees, whether the record applies.
export function stageActivity(store, actor, activity, opts = {}, when = () => true) {
  store.stage((state) => (when(state) ? activityWrites(store.dir, actor, activity, opts) : {}));
}

export function removeActivity(store, machineName, laneName) {
  const file = activityFile(machineName, laneName);
  if (!fs.existsSync(path.join(store.dir, file))) return false;
  store.write(() => ({ writes: { [file]: null }, message: `activity(${machineName}:${laneName}): lane removed`, result: null }));
  return true;
}
