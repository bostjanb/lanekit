import { liveActivities, heartbeatStale } from "../activity.mjs";
import { pausedNow } from "../control.mjs";
import { UsageError } from "../errors.mjs";
import { hostView, pauseOf } from "../portfolio.mjs";
import { readProfile } from "../profile.mjs";
import { makeIo } from "../service/io.mjs";
import { serviceConfig, serviceFor } from "../service/index.mjs";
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
  if (state === "running") lines.push(...lanes.map((l) => lane(l, now.getTime())));
  const sleeps = readSleeps(ctx.home).filter((s) => now - Date.parse(s.to) < SHOW_SLEEPS_MS);
  lines.push(...sleeps.map(slept));
  const json = { worker, service: state, pid, paused, lanes, sleeps };
  return { text: lines.join("\n"), json };
}

function signal(ctx, svc, cfg, io, now) {
  const { state } = svc.query(cfg, io);
  if (state !== "running" && !io.dry) return { text: `the worker is ${state}`, json: { signalled: false, service: state } };
  svc.signal(cfg, io, "SIGINT");
  if (now) {
    io.sleep(1000);
    svc.signal(cfg, io, "SIGINT");
  }
  const text = now ? "stopping now: the running tasks are parked with their work" : "stopping: the running tasks finish first, nothing new starts; lk worker status shows when it is done";
  return { text, json: { signalled: true, now } };
}

function shown(io, lines) {
  return io.dry ? ["would run, in order:", ...io.shown.map((s) => `  ${s}`), ...lines].join("\n") : lines.join("\n");
}

// The unit takes its memory cap from the machine profile, so install reads the latest store.
function installProfile(ctx) {
  try {
    ctx.store.syncForRead();
  } catch {}
  return readProfile(ctx.store.dir, ctx.machine.machine, ctx.project);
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
  const cfg = serviceConfig(ctx, ctx.home, process.env, action === "install" ? installProfile(ctx) : null);
  const io = makeIo({ dry: ctx.values["dry-run"] === true });
  if (action === "status") return status(ctx, svc, cfg, io);
  if (action === "logs") {
    const r = svc.logs(cfg, io, { lines, follow: ctx.values["no-follow"] !== true });
    return { text: null, json: { code: r.code }, exit: r.code === 0 ? 0 : 1 };
  }
  if (action === "stop") return signal(ctx, svc, cfg, io, ctx.values.now === true);
  if (action === "install") {
    if (io.dry) io.shown.push(`write ${svc.file(cfg)}`);
    const notes = svc.install(cfg, io);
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
