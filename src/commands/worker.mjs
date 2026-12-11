import fs from "node:fs";
import path from "node:path";
import { liveActivities, heartbeatStale, readActivity } from "../activity.mjs";
import { bundleNow } from "../bundle.mjs";
import { expandHome, loadProject, useStoreConfig } from "../config.mjs";
import { pausedNow } from "../control.mjs";
import { UsageError } from "../errors.mjs";
import { readJournal, runFiles } from "../journal.mjs";
import { locksOf, sameStart, startOf } from "../lock.mjs";
import { hostView, pauseOf } from "../portfolio.mjs";
import { readProfile } from "../profile.mjs";
import { makeIo } from "../service/io.mjs";
import { serviceConfig, serviceFor } from "../service/index.mjs";
import { createStore } from "../store.mjs";
import { ago } from "../term.mjs";
import { readSleeps } from "./run.mjs";

const ACTIONS = ["install", "uninstall", "start", "stop", "status", "logs"];
const USAGE = `lk worker ${ACTIONS.join("|")} [--now] [--dry-run] [--lines <n>] [--no-follow]`;

export const meta = {
  usage: USAGE,
  summary: "Run the worker as a service of this account, a systemd user service or a launchd agent: install, uninstall, start, status, logs; stop lets the running tasks finish, stop --now parks them with their work",
  mode: "none",
  options: { now: { type: "boolean" }, "dry-run": { type: "boolean" }, lines: { type: "string" }, "no-follow": { type: "boolean" } },
};

const ONLY = { now: ["stop"], "dry-run": ["install", "uninstall", "start", "stop"], lines: ["logs"], "no-follow": ["logs"] };

function lanesOf(ctx, now) {
  const mine = liveActivities(ctx.store.dir, ctx.machine, ctx.project.project).filter((a) => a.machine === ctx.machine.machine);
  return mine.map((a) => ({
    lane: a.lane,
    activity: a.activity,
    since: a.since,
    heartbeat: a.heartbeat,
    stale: heartbeatStale(a, now),
  }));
}

function lane(l, now) {
  if (l.stale) return `${l.lane}: ${l.activity}, no heartbeat${l.heartbeat ? ` since ${l.heartbeat}` : ""}`;
  return `${l.lane}: ${l.activity}, heartbeat ${ago(now - Date.parse(l.heartbeat))} ago`;
}

const SHOW_SLEEPS_MS = 24 * 3600_000;

function slept(s) {
  const ms = Date.parse(s.to) - Date.parse(s.from);
  return `the host slept ${s.from} to ${s.to} (${ago(ms)}) while it held ${s.claims.join(", ")}`;
}

function status(ctx, svc, cfg, io) {
  const { state, pid } = svc.query(cfg, io);
  try {
    ctx.store.syncForRead();
  } catch {}
  const control = pauseOf(ctx.machine, ctx.home, ctx.store.dir, hostView(ctx.machine, ctx.home, { sync: true }));
  const paused = pausedNow(control) ? control : null;
  const now = new Date();
  const lanes = lanesOf(ctx, now);
  const busy = lanes.filter((l) => l.activity !== "idle" && !l.activity.startsWith("paused"));
  let worker = state;
  if (state === "running") worker = paused ? "paused" : busy.length ? "working" : "idle";
  const lines = [`worker: ${worker}${pid ? ` (pid ${pid})` : ""}, ${svc.kind}`];
  if (paused) lines.push(`paused ${paused.pausedUntil ? `until ${paused.pausedUntil}` : "until resumed"}: ${paused.reason}`);
  const stop = pendingStop(ctx, pid);
  if (stop) lines.push(`${stop.now ? "stopping now" : "stopping when its running tasks have ended"}, since ${stop.at}`);
  if (state === "running") lines.push(...lanes.map((l) => lane(l, now.getTime())));
  const sleeps = readSleeps(ctx.home).filter((s) => now - Date.parse(s.to) < SHOW_SLEEPS_MS);
  lines.push(...sleeps.map(slept));
  const json = { worker, service: state, pid, paused, stopping: stop, lanes, sleeps };
  return { text: lines.join("\n"), json };
}

// The stop lk sent to the worker that runs now, { at, now }, or null. A second SIGINT parks
// the tasks of a worker that is stopping (8.9), so the next lk worker stop must know.
const stopFile = (home) => path.join(home, "host", "worker-stop.json");

function pendingStop(ctx, pid) {
  try {
    const s = JSON.parse(fs.readFileSync(stopFile(ctx.home), "utf8"));
    return pid !== null && s.pid === pid && sameStart(s.start, startOf(pid)) ? { at: s.at, now: s.now === true } : null;
  } catch {
    return null;
  }
}

function writeStop(ctx, pid, now) {
  fs.mkdirSync(path.dirname(stopFile(ctx.home)), { recursive: true });
  fs.writeFileSync(stopFile(ctx.home), `${JSON.stringify({ pid, start: startOf(pid), at: new Date().toISOString(), now })}\n`);
}

// What the worker `pid` works on, [{ project, lane, doing }], of every project: the lanes
// whose run lock it holds, each with its task or its bundle.
function workOf(ctx, pid) {
  if (pid === null) return [];
  const projects = [...new Set([ctx.project.project, ...ctx.machine.projects.map((p) => p.name)])];
  const lanes = locksOf(ctx.home, new Set([pid])).map((name) => /^run-(.+)\.lock$/.exec(name)?.[1]).filter(Boolean);
  return lanes.map((key) => {
    const project = projects.filter((p) => key.startsWith(`${p}-`)).sort((a, b) => b.length - a.length)[0];
    if (!project) return { project: null, lane: key, doing: "a task" };
    const lane = key.slice(project.length + 1);
    return { project, lane, doing: doingOf(ctx, project, lane) };
  });
}

function doingOf(ctx, project, lane) {
  const bundle = bundleNow(ctx.home, project, lane);
  if (bundle) return bundle.activity;
  let journal = null;
  try {
    journal = readJournal(runFiles(ctx.home, project, lane).journal);
  } catch {}
  if (!journal?.id) return "looking for a task";
  const activity = readActivity(path.join(ctx.home, "stores", project), ctx.machine.machine, lane)?.activity;
  return activity?.includes(journal.id) ? activity : `${journal.id} (${journal.phase})`;
}

const workLines = (work) => work.map((w) => `  ${w.project ? `${w.project}:` : ""}${w.lane} ${w.doing}`);

function signal(ctx, svc, cfg, io, now) {
  const { state, pid } = svc.query(cfg, io);
  if (state !== "running" && !io.dry) return { text: `the worker is ${state}`, json: { signalled: false, service: state } };
  const work = io.dry ? [] : workOf(ctx, pid);
  const pending = io.dry ? null : pendingStop(ctx, pid);
  if (pending && !now) {
    const what = pending.now ? `the worker is stopping now, since ${pending.at}` : `a stop is pending since ${pending.at}`;
    const then = work.length ? "the worker waits for:" : "no task runs, so the worker ends in a moment";
    const hint = work.length && !pending.now ? ["lk worker stop --now parks them"] : [];
    return { text: [`${what}, no signal sent; ${then}`, ...workLines(work), ...hint].join("\n"), json: { signalled: false, pending: true, since: pending.at, now: pending.now, waitsFor: work } };
  }
  const send = () => {
    const r = svc.signal(cfg, io, "SIGINT");
    if (r.code !== 0) throw new Error(`could not signal the worker: ${r.stderr.trim() || `exit ${r.code}`}`);
  };
  send();
  if (!io.dry && pid !== null) writeStop(ctx, pid, now);
  // A worker that is stopping already took its first SIGINT.
  if (now && !pending) {
    io.sleep(1000);
    send();
  }
  const text = now ? "stopping now: the running tasks are parked with their work" : "stopping: the running tasks finish first, nothing new starts; lk worker status shows when it is done";
  return { text: [text, ...workLines(work)].join("\n"), json: { signalled: true, now, waitsFor: work } };
}

function shown(io, lines) {
  return io.dry ? ["would run, in order:", ...io.shown.map((s) => `  ${s}`), ...lines].join("\n") : lines.join("\n");
}

// One worker serves every project of the host, so the unit takes its memory cap from the
// profiles of all of them (workerMemoryCap): this project's and each other project the machine
// file lists, only those the portfolio assigns to the host when there is one. When the machine
// file does not list this project, the worker serves this project alone (projectsOf in run.mjs),
// so only its profile counts. Install reads the latest stores; a project whose profile cannot
// be read gets a note.
function installProfile(ctx) {
  const view = hostView(ctx.machine, ctx.home, { sync: true });
  const assigned = (name) => !view || view.error || Boolean(view.projects[name]);
  const profiles = [];
  const notes = [];
  if (assigned(ctx.project.project)) {
    try {
      ctx.store.syncForRead();
    } catch {}
    profiles.push(readProfile(ctx.store.dir, ctx.machine.machine, ctx.project));
  }
  const registered = (ctx.machine.projects ?? []).some((e) => e.name === ctx.project.project);
  for (const entry of registered ? ctx.machine.projects : []) {
    if (entry.name === ctx.project.project || !assigned(entry.name)) continue;
    try {
      const dir = expandHome(entry.path);
      const project = loadProject(dir, dir);
      const store = createStore(project, ctx.home);
      try {
        store.syncForRead();
      } catch {}
      useStoreConfig(project, store.dir);
      profiles.push(readProfile(store.dir, ctx.machine.machine, project));
    } catch (e) {
      notes.push(`${entry.name}: could not read its profile for the memory cap: ${e.message.split("\n")[0]}`);
    }
  }
  return { profiles, notes };
}

export function run(ctx) {
  const [action, ...extra] = ctx.positionals;
  if (!ACTIONS.includes(action) || extra.length) throw new UsageError(`usage: ${USAGE}`);
  for (const [option, actions] of Object.entries(ONLY)) {
    if (ctx.values[option] !== undefined && !actions.includes(action)) throw new UsageError(`--${option} is for lk worker ${actions.join(", ")}`);
  }
  const lines = ctx.values.lines === undefined ? 50 : Number(ctx.values.lines);
  if (!Number.isInteger(lines) || lines < 1) throw new UsageError(`--lines ${ctx.values.lines}: use a whole number of 1 or more`);
  const svc = serviceFor();
  const read = action === "install" ? installProfile(ctx) : { profiles: [], notes: [] };
  const cfg = serviceConfig(ctx, ctx.home, process.env, read.profiles);
  const io = makeIo({ dry: ctx.values["dry-run"] === true });
  if (action === "status") return status(ctx, svc, cfg, io);
  if (action === "logs") {
    const r = svc.logs(cfg, io, { lines, follow: ctx.values["no-follow"] !== true });
    return { text: null, json: { code: r.code }, exit: r.code === 0 ? 0 : 1 };
  }
  if (action === "stop") return signal(ctx, svc, cfg, io, ctx.values.now === true);
  if (action === "install") {
    if (io.dry) io.shown.push(`write ${svc.file(cfg)}`);
    const notes = [...read.notes, ...svc.install(cfg, io)];
    const text = io.dry ? [shown(io, []), "", svc.text(cfg)].join("\n") : [`installed ${svc.file(cfg)} and started the worker`, ...notes].join("\n");
    return { text, json: { file: svc.file(cfg), steps: io.dry ? io.shown : undefined, notes } };
  }
  if (action === "uninstall") {
    if (io.dry) io.shown.push(`remove ${svc.file(cfg)}`);
    svc.uninstall(cfg, io);
    return { text: io.dry ? shown(io, []) : `removed ${svc.file(cfg)}`, json: { file: svc.file(cfg) } };
  }
  const r = svc.start(cfg, io);
  if (r.code !== 0) throw new UsageError(`could not start the worker: ${r.stderr.trim() || `exit ${r.code}`}; is it installed? lk worker install`);
  return { text: io.dry ? shown(io, []) : "the worker is starting; lk worker status shows it", json: { started: true } };
}
