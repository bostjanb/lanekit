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

const settled = (r) => r.fm.state === "dropped" || (r.fm.kind === "task" ? r.fm.state === "landed" : r.fm.state === "answered");

// Whether one entry of a plan's `after` still holds the plan back, and why (SPEC 3). A plan
// or a phase is over when the plan is done, or it has tasks and each is landed or dropped.
export function afterHold(state, ref) {
  const [id, phase] = String(ref).split(":");
  const rec = state.byId.get(id);
  if (!rec) return `${ref} is unknown`;
  if (rec.fm.state === "dropped") return `${ref} is dropped`;
  if (rec.fm.kind !== "plan") return isResolved(state, id) ? null : `${ref} is ${rec.fm.state}`;
  if (rec.fm.state === "done") return null;
  const items = state.records.filter((r) => r.dir === "items" && r.fm.plan === id && (phase === undefined || r.fm.phase === phase));
  const left = items.filter((r) => !settled(r)).length;
  if (items.some((r) => r.fm.kind === "task") && left === 0) return null;
  return left ? `${ref} has ${left} item${left === 1 ? "" : "s"} left` : `${ref} has no tasks yet`;
}

export const afterHolds = (state, plan) => asList(plan.fm.after).map((ref) => afterHold(state, ref)).filter(Boolean);

export function ineligibility(state, task, lane, { stacked = false } = {}) {
  const { fm } = task;
  const reasons = [];
  if (fm.state !== "open") reasons.push(`state is ${fm.state}`);
  const plan = state.byId.get(fm.plan);
  if (plan?.fm.kind === "plan" && PLAN_HOLDS.includes(plan.fm.state)) reasons.push(`plan ${plan.stem} is ${plan.fm.state === "waiting" ? "paused" : plan.fm.state}`);
  if (plan?.fm.kind === "plan") for (const hold of afterHolds(state, plan)) reasons.push(`plan ${plan.stem} is after ${hold}`);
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

// The last `review` record of a task under ## Runs, without its note; "" when it has none.
function lastReview(rec) {
  const m = /^## Runs[ \t]*$/m.exec(rec?.body ?? "");
  if (!m) return "";
  const rest = rec.body.slice(m.index + m[0].length);
  const next = /^## /m.exec(rest);
  const last = (next ? rest.slice(0, next.index) : rest).split("\n").filter((l) => /^- \S+ \S+ review(?: |$)/.test(l)).at(-1);
  return last?.split(" \u2014 ")[0] ?? "";
}

// What the worker writes into a `review` record, and a hand `lk done` does not (SPEC 8.4).
const WORKER_REVIEW = / result=lane=\S+ model=\S* sessions=\S* turns=\S+ cost=\S+ verdict=(\S+) gate=\S/;

// Whether the worker put the task in review: its last `review` record under ## Runs is the
// worker's, whatever the verdict (SPEC 8.5).
export function workerReview(rec) {
  return rec?.fm.kind === "task" && rec.fm.state === "review" && WORKER_REVIEW.test(lastReview(rec));
}

// The commit a task in review passed its review at, or null (SPEC 3): its last `review` record
// under ## Runs carries `verdict=pass`, the verdict of the worker's reviewer, and names the
// commit by its full name. A task with a red result has not passed.
export function passedTip(rec) {
  if (rec?.fm.kind !== "task" || rec.fm.state !== "review" || rec.fm.result_red !== undefined) return null;
  const record = lastReview(rec);
  if (WORKER_REVIEW.exec(record)?.[1] !== "pass") return null;
  const tip = / commits=(\S+)/.exec(record)?.[1].split(/\.{2,3}/).at(-1);
  return tip !== undefined && /^[0-9a-f]{40}$/.test(tip) ? tip : null;
}

// The tasks not yet landed that a lane cut from the review branches of `ids` holds: those
// tasks and, through `stacked_on`, the ones their branches were cut from in turn.
export function stackOf(state, ids) {
  const seen = new Set();
  const walk = (id) => {
    const rec = state.byId.get(id);
    if (seen.has(id) || rec?.fm.state === "landed") return;
    seen.add(id);
    asList(rec?.fm.stacked_on).forEach(walk);
  };
  ids.forEach(walk);
  return [...seen];
}

const OVERLAP = /^paths overlap (\S+)$/;

// The tasks the worker stacks `task` on when a lane has nothing eligible, or null when it
// does not take it (SPEC 3). Narrower than a stacked claim by hand: the only reasons that
// hold the task are path overlaps, each with a task in review that passed its review; a
// claimed task, a serial path or any other reason rules it out, and so does a stack of more
// than `max` tasks that have not landed.
export function stackedTake(state, task, lane, max) {
  if (!(max > 0)) return null;
  const bases = ineligibility(state, task, lane).map((reason) => OVERLAP.exec(reason)?.[1]);
  if (!bases.length || bases.includes(undefined)) return null;
  const stack = stackOf(state, bases);
  if (stack.length > max || stack.some((id) => passedTip(state.byId.get(id)) === null)) return null;
  return bases;
}

// The tasks of `stacked_on` that left review without landing (SPEC 8.5): sent back,
// released, taken again, dropped or gone. The work of `task` was cut from a branch that will
// not land as it was.
export function lostBases(state, task) {
  return asList(task.fm.stacked_on).filter((id) => !["review", "landed"].includes(state.byId.get(id)?.fm.state));
}

// The open tasks that work in flight or a missing answer holds back from a lane of `lane`,
// each with its reasons, in the order they would be taken (SPEC 5). A task of the other lane
// kind is not this lane's, and one held by its plan is listed by `lk plans`: neither is here.
export function heldTasks(state, lane) {
  return state.records
    .filter((r) => r.fm.kind === "task" && r.fm.state === "open")
    .map((rec) => ({ rec, reasons: ineligibility(state, rec, lane) }))
    .filter((h) => h.reasons.length && !h.reasons.some((reason) => /^(lane|plan) /.test(reason)))
    .sort((a, b) => compareTasks(state, a.rec, b.rec));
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
