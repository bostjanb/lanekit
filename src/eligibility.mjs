import { PLAN_HOLDS, asList, isResolved, numberOf, pathsOverlap } from "./items.mjs";
import { profileRefusal } from "./profile.mjs";
import { agentOf, resolveModel } from "./tiers.mjs";

export function stackableBases(state, task) {
  const open = asList(task.fm.depends_on).filter((d) => !isResolved(state, d));
  const ok = open.every((d) => {
    const r = state.byId.get(d);
    return r?.fm.kind === "task" && r.fm.state === "review";
  });
  return ok ? open : [];
}

// Tasks in review whose paths overlap the task's: work that exists and that a stacked claim
// builds upon (SPEC 3). A claimed task is a real collision and is never a base.
export function overlapBases(state, task) {
  return state.records.filter((o) => o !== task && o.fm.kind === "task" && o.fm.state === "review" && pathsOverlap(task.fm.paths, o.fm.paths)).map((o) => o.stem);
}

export function stackBases(state, task) {
  return [...new Set([...stackableBases(state, task), ...overlapBases(state, task)])];
}

// The first of the project's serial paths that both tasks' paths overlap, or null (SPEC 3).
export function sharedSerialPath(config, a, b) {
  return (config.serialPaths ?? []).find((s) => pathsOverlap([s], a) && pathsOverlap([s], b)) ?? null;
}

export function ineligibility(state, task, lane, { stacked = false } = {}) {
  const { fm } = task;
  const reasons = [];
  if (fm.state !== "open") reasons.push(`state is ${fm.state}`);
  const plan = state.byId.get(fm.plan);
  if (plan?.fm.kind === "plan" && PLAN_HOLDS.includes(plan.fm.state)) reasons.push(`plan ${plan.stem} is ${plan.fm.state === "waiting" ? "paused" : plan.fm.state}`);
  const bases = stacked ? stackBases(state, task) : [];
  const dependencyBases = stacked ? stackableBases(state, task) : [];
  for (const dep of asList(fm.depends_on)) {
    if (!isResolved(state, dep) && !dependencyBases.includes(dep)) reasons.push(`depends on unresolved ${dep}`);
  }
  if (fm.waits_on) reasons.push(`waits on ${fm.waits_on}`);
  const taskLane = fm.lane ?? "any";
  if (lane && taskLane !== "any" && taskLane !== lane) reasons.push(`lane ${taskLane} does not match ${lane}`);
  for (const other of state.records) {
    if (other === task || other.fm.kind !== "task") continue;
    if (!["claimed", "review"].includes(other.fm.state)) continue;
    const serial = sharedSerialPath(state.config, fm.paths, other.fm.paths);
    if (serial !== null) {
      reasons.push(`serial path ${serial} is held by ${other.stem}`);
      continue;
    }
    if (bases.includes(other.stem)) continue;
    if (pathsOverlap(fm.paths, other.fm.paths)) reasons.push(`paths overlap ${other.stem}`);
  }
  return reasons;
}

function phaseIndex(state, task) {
  const phases = asList(state.byId.get(task.fm.plan)?.fm.phases);
  const i = phases.indexOf(task.fm.phase);
  return i < 0 ? phases.length : i;
}

export function compareTasks(state, a, b) {
  const byPriority = Number(a.fm.priority ?? 50) - Number(b.fm.priority ?? 50);
  if (byPriority) return byPriority;
  if (a.fm.plan !== undefined && a.fm.plan === b.fm.plan) {
    const byPhase = phaseIndex(state, a) - phaseIndex(state, b);
    if (byPhase) return byPhase;
  }
  return numberOf(a.stem) - numberOf(b.stem);
}

export function eligibleTasks(state, lane) {
  return state.records
    .filter((r) => r.fm.kind === "task" && ineligibility(state, r, lane).length === 0)
    .sort((a, b) => compareTasks(state, a, b));
}

// What `lk next --take` may claim for a session of `maxTier` (SPEC 3): eligible, no stronger
// than the session, with a model to run on. A task without `tier` is of unknown strength, so
// only a session of the strongest tier takes it. The machine's profile narrows it further.
export function takeableTasks(state, lane, maxTier, profile = null) {
  const { tiers } = agentOf(state.config);
  const max = tiers.indexOf(maxTier);
  const rank = (r) => (r.fm.tier === undefined ? tiers.length - 1 : tiers.indexOf(r.fm.tier));
  return eligibleTasks(state, lane).filter((r) => max >= 0 && rank(r) >= 0 && rank(r) <= max && resolveModel(state.config, r).model !== null && profileRefusal(state.config, profile, r) === null);
}
