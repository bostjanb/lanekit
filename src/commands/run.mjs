import fs from "node:fs";
import { defaultBranches, expandHome, laneActor, loadMachine, loadProject, useStoreConfig } from "../config.mjs";
import { pausedNow } from "../control.mjs";
import { hostView, notWorked, pauseOf } from "../portfolio.mjs";
import { UsageError } from "../errors.mjs";
import { Stopped, installSignals, live, sleep } from "../exec.mjs";
import { runFiles } from "../journal.mjs";
import { claimedTasks, laneBusy, machineClaims, ownCheckout, requireKey, workerLane } from "../lanes.mjs";
import { useProfile } from "../profile.mjs";
import { bundleLane, bundleTick, laneKind, tick, workerTasks } from "../runner.mjs";
import { checkPlans, checkProjects, lacksOf, makeScope, plansOf } from "../run-scope.mjs";
import { createStore } from "../store.mjs";

export const meta = {
  usage: "lk run [--once] [--until-empty] [--lane <name>] [--project <name>]... [--plan <id>]... [--tasks <n>] [--for <duration>] [--until <time>]",
  summary: "The worker of this machine: for every project registered here it fills the free lanes by priority and takes each task through implement, review, gate and publish for review; --lane or a lane's folder narrows it to one lane, --project and --plan to some projects or plans, --tasks, --for and --until bound the run",
  mode: "none",
  options: {
    once: { type: "boolean" },
    lane: { type: "string" },
    "until-empty": { type: "boolean" },
    project: { type: "string", multiple: true },
    plan: { type: "string", multiple: true },
    tasks: { type: "string" },
    for: { type: "string" },
    until: { type: "string" },
  },
};

// A tick that ends like this did no work: the lane rests until the next poll.
const RESTS = ["idle", "busy", "offline", "resources", "locked", "error", "yielded", "paused"];

function pickLane(ctx) {
  const name = ctx.values.lane;
  const found = name
    ? ctx.machine.lanes.find((l) => l.project === ctx.project.project && l.name === name)
    : ctx.lane;
  if (!found) throw new UsageError(`no lane ${name} for ${ctx.project.project}`);
  if (!workerLane(found)) throw new UsageError(`lane ${found.name} is the project's own checkout; the worker does not work in it`);
  return { ...found, path: expandHome(found.path) };
}

function line(r, where = null) {
  const parts = [`${where ? `${where} ` : ""}tick: ${r.status}`];
  if (r.id) parts.push(r.id);
  if (r.note) parts.push(`(${r.note})`);
  return parts.join(" ");
}

function delay(machine, r) {
  const { idleSleepSec, limitSleepSec } = machine.runner;
  if (r.status === "paused") {
    const left = r.until ? (Date.parse(r.until) - Date.now()) / 1000 : limitSleepSec;
    return Math.max(1, Math.min(limitSleepSec, left));
  }
  return RESTS.includes(r.status) ? idleSleepSec : 0;
}

const stopped = () => ({ text: live.parking ? "stopped; the running tasks are parked" : "stopped; the journal is kept", json: { status: "stopped-by-signal" } });
const ended = (scope) => ({ text: `stopped: ${scope.why()}`, json: { status: "limit", why: scope.why() } });

async function oneLane(ctx) {
  const { scope } = ctx;
  const lane = pickLane(ctx);
  checkProjects(scope, [ctx.project.project]);
  if (scope.plans) {
    ctx.store.sync();
    checkPlans(scope, plansOf(ctx.store.load({ strict: false })));
  }
  const rctx = { ...ctx, lane, actor: laneActor(ctx.machine, lane) };
  if (ctx.values.once) {
    try {
      const r = await tick(rctx);
      return { text: line(r), json: r };
    } catch (e) {
      if (e instanceof Stopped) return stopped();
      throw e;
    }
  }
  while (!live.stopping && !scope.ending()) {
    let r;
    try {
      r = await tick(rctx);
    } catch (e) {
      if (e instanceof Stopped) break;
      r = { status: "error", note: e.message.split("\n")[0] };
    }
    if (r.status !== "idle") console.log(line(r));
    if (r.status === "finished") scope.taken += 1;
    if (ctx.values["until-empty"] && RESTS.includes(r.status)) return { text: `stopped: ${r.note ?? "nothing is left"}`, json: { status: "empty", last: r } };
    await sleep(scope.wait(delay(ctx.machine, r)));
  }
  return live.stopping ? stopped() : ended(scope);
}

// The projects the worker serves, first first: the ones the machine file registers, by
// priority and name; when it does not register the project lk runs in, that project alone.
function projectsOf(ctx, view) {
  const entries = ctx.machine.projects.map((e) => ({ ...e, priority: view?.projects[e.name]?.priority ?? e.priority })).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const all = entries.some((e) => e.name === ctx.project.project)
    ? entries.map((e) => (e.name === ctx.project.project ? { ...e, here: true } : e))
    : [{ name: ctx.project.project, here: true }];
  checkProjects(ctx.scope, all.map((e) => e.name));
  return ctx.scope.projects ? all.filter((e) => ctx.scope.projects.includes(e.name)) : all;
}

// The context of one project, its store synced. Another project gets its own machine
// object, because a profile changes it, and the profile's environment apart.
function contextOf(ctx, entry) {
  if (entry.here) {
    ctx.store.sync();
    useStoreConfig(ctx.project, ctx.store.dir);
    useProfile(ctx.machine, ctx.project, ctx.store.dir);
    return ctx;
  }
  const dir = expandHome(entry.path);
  const project = loadProject(dir, dir);
  const store = createStore(project, ctx.home);
  store.sync();
  useStoreConfig(project, store.dir);
  const machine = loadMachine();
  const env = {};
  useProfile(machine, project, store.dir, env);
  defaultBranches(project, [project.root, ...machine.lanes.filter((l) => l.project === project.project).map((l) => expandHome(l.path))]);
  return { ...ctx, project, store, machine, env, lane: null, actor: machine.actor };
}

// One look at every project: start a tick in each lane that has work to continue, then in
// free lanes while the project has a task the worker may take and the machine has a slot.
// A started tick runs to its claim before this returns, so the next lane sees it.
function pass(ctx, running, rested, start) {
  const { scope } = ctx;
  const seen = { projects: 0, paused: 0, pollSec: null, notes: [] };
  let active = null;
  const contexts = [];
  const unserved = [];
  const view = hostView(ctx.machine, ctx.home, { sync: true });
  for (const entry of projectsOf(ctx, view)) {
    try {
      const pctx = contextOf(ctx, entry);
      const lacks = lacksOf(pctx.project);
      if (!lacks) contexts.push(pctx);
      else if (scope.plans && !scope.checked) unserved.push({ name: entry.name, lacks, plans: plansOf(pctx.store.load({ strict: false })) });
    } catch (e) {
      seen.notes.push(`${entry.name}: ${e.message.split("\n")[0]}`);
    }
  }
  if (scope.plans && !scope.checked) {
    checkPlans(scope, [...new Set(contexts.flatMap((c) => plansOf(c.store.load({ strict: false }))))], unserved);
    scope.checked = true;
  }
  const claims = () => contexts.reduce((n, c) => n + machineClaims(c.store.load({ strict: false }), c.machine).length, 0);
  for (const pctx of contexts) {
    const { project, store, machine, home } = pctx;
    seen.projects += 1;
    seen.pollSec = Math.min(seen.pollSec ?? Infinity, project.run.pollSec);
    if (pausedNow(pauseOf(machine, home, store.dir, view))) {
      seen.paused += 1;
      continue;
    }
    const unassigned = notWorked(view, machine, project.project);
    if (unassigned) {
      seen.notes.push(`${project.project}: ${unassigned}`);
      continue;
    }
    const cap = view?.projects[project.project].lanes ?? Infinity;
    if (scope.closed()) continue;
    const lanes = machine.lanes.filter((l) => l.project === project.project && workerLane(l)).map((l) => ({ ...l, path: expandHome(l.path) }));
    for (const lane of lanes) {
      const key = `${project.project}:${lane.name}`;
      if (running.has(key) || rested.has(key) || !fs.existsSync(lane.path)) continue;
      const actor = laneActor(machine, lane);
      const lctx = { ...pctx, lane, actor, slots: "worker" };
      const state = store.load({ strict: false });
      const held = claimedTasks(state, (by) => by === actor).length > 0;
      const resumes = fs.existsSync(runFiles(home, project.project, lane.name).journal) || (held && laneKind(lane) === "server");
      if (!resumes) {
        if (held || workerTasks(lctx, state, laneKind(lane)).length === 0) continue;
        if (scope.full()) continue;
        if (laneKind(lane) === "dev" && laneBusy({ ...lctx, state }, lane)) continue;
        if (machineClaims(state, machine).length >= cap) continue;
        active ??= claims();
        if (machine.maxActiveLanes !== null && active >= machine.maxActiveLanes) {
          seen.notes.push(`${project.project}: ${active} task(s) claimed on this machine, the profile allows ${machine.maxActiveLanes}`);
          break;
        }
        active += 1;
      }
      start(key, lctx, !resumes);
    }
    if (scope.plans) continue;
    const state = store.load({ strict: false });
    const free = lanes.filter((l) => laneKind(l) === "dev" && !ownCheckout(l) && !running.has(`${project.project}:${l.name}`) && !rested.has(`${project.project}:${l.name}`) && fs.existsSync(l.path));
    const quiet = ![...running.keys()].some((k) => k.startsWith(`${project.project}:`));
    const at = bundleLane(pctx, state, free.filter((l) => !laneBusy({ ...pctx, state }, l)), quiet);
    if (at) start(`${project.project}:${at.name}`, { ...pctx, lane: at, actor: laneActor(machine, at) }, false, bundleTick);
  }
  return seen;
}

async function everyProject(ctx) {
  const once = ctx.values.once === true;
  const untilEmpty = ctx.values["until-empty"] === true;
  const running = new Map();
  const rested = new Set();
  const results = [];
  const { scope } = ctx;
  const fresh = new Set();
  const start = (key, lctx, take, work = tick) => {
    if (take) {
      scope.taken += 1;
      fresh.add(key);
    }
    running.set(
      key,
      work(lctx).then(
        (r) => ({ key, r }),
        (e) => ({ key, r: e instanceof Stopped ? { status: "stopped-by-signal" } : { status: "error", note: e.message.split("\n")[0] } }),
      ),
    );
  };
  const settle = ({ key, r }) => {
    running.delete(key);
    if (fresh.delete(key) && !r.id) scope.taken -= 1;
    results.push({ lane: key, ...r });
    if (RESTS.includes(r.status)) rested.add(key);
    if (r.status !== "stopped-by-signal" && !once) console.log(line(r, key));
  };
  let why = null;
  let status = "empty";
  while (!live.stopping && !live.finishing) {
    const seen = pass(ctx, running, rested, start);
    if (seen.projects === 0) throw new UsageError(`lk run needs a project with a "run" block and a land branch${seen.notes.length ? `: ${seen.notes.join("; ")}` : ""}`);
    if (once) break;
    if (running.size === 0) {
      if (scope.ending()) {
        why = scope.why();
        status = "limit";
        break;
      }
      if (untilEmpty) {
        const held = results.filter((r) => rested.has(r.lane) && r.note).map((r) => `${r.lane}: ${r.note}`);
        why = seen.paused === seen.projects ? "paused" : [...seen.notes, ...new Set(held)].join("; ") || "nothing is left";
        break;
      }
      rested.clear();
      await sleep(scope.wait(seen.pollSec));
      continue;
    }
    let wake;
    const poll = new Promise((resolve) => {
      const timer = setTimeout(resolve, scope.wait(seen.pollSec) * 1000, null);
      wake = () => {
        clearTimeout(timer);
        resolve(null);
      };
    });
    live.wake = wake;
    const first = await Promise.race([...running.values(), poll]);
    wake();
    live.wake = null;
    if (first === null) rested.clear();
    else settle(first);
  }
  for (const ended of await Promise.all(running.values())) settle(ended);
  if (once) return { text: results.map((r) => line(r, r.lane)).join("\n") || "tick: idle", json: { status: "once", ticks: results } };
  if (why !== null) return { text: `stopped: ${why}`, json: { status, why, ticks: results } };
  if (live.stopping) return stopped();
  return { text: `stopped: ${scope.why()}`, json: { status: "limit", why: scope.why(), ticks: results } };
}

export async function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${meta.usage}`);
  ctx.scope = makeScope(ctx.values);
  const off = installSignals();
  try {
    if (ctx.values.lane || (ctx.lane && workerLane(ctx.lane))) {
      requireKey(ctx.project.run, "run");
      requireKey(ctx.project.landBranch, "landBranch");
      return await oneLane(ctx);
    }
    return await everyProject(ctx);
  } finally {
    off();
  }
}
