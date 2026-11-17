import { asList, isResolved, numberOf, pathsOverlap } from "./items.mjs";

export function ineligibility(state, task, lane) {
  const { fm } = task;
  const reasons = [];
  if (fm.state !== "open") reasons.push(`state is ${fm.state}`);
  for (const dep of asList(fm.depends_on)) {
    if (!isResolved(state, dep)) reasons.push(`depends on unresolved ${dep}`);
  }
  if (fm.waits_on) reasons.push(`waits on ${fm.waits_on}`);
  const taskLane = fm.lane ?? "any";
  if (lane && taskLane !== "any" && taskLane !== lane) reasons.push(`lane ${taskLane} does not match ${lane}`);
  for (const other of state.records) {
    if (other === task || other.fm.kind !== "task") continue;
    if (!["claimed", "review"].includes(other.fm.state)) continue;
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
