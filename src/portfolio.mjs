import { expandHome, loadProject, useStoreConfig } from "./config.mjs";
import { eligibleTasks } from "./eligibility.mjs";
import { blockingCount } from "./gaps.mjs";
import { claimedTasks, machineClaims } from "./lanes.mjs";
import { isLive, overall, planProgress } from "./progress.mjs";
import { createStore } from "./store.mjs";

export function decideStart({ self, others, active, cap }) {
  if (cap === null || cap === undefined) return { action: "start" };
  if (active >= cap) return { action: "wait", active, cap };
  if (active + 1 < cap) return { action: "start" };
  const ahead = others
    .filter((o) => o.priority < self.priority && o.eligible > 0 && o.freeLanes > 0)
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))[0];
  return ahead ? { action: "yield", to: ahead.name } : { action: "start" };
}

export function readProject(entry, home, { offline = false } = {}) {
  try {
    const dir = expandHome(entry.path);
    const project = loadProject(dir, dir);
    const store = createStore(project, home);
    if (offline) store.requireCheckout();
    else store.sync();
    useStoreConfig(project, store.dir);
    return { ok: true, project, state: store.load({ strict: false }) };
  } catch (e) {
    return { ok: false, reason: e.message.split("\n")[0] };
  }
}

export function portfolioRows(machine, home, { offline = false, group, now = new Date() } = {}) {
  return machine.projects
    .filter((p) => group === undefined || p.group === group)
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
    .map((entry) => {
      const base = { name: entry.name, group: entry.group, priority: entry.priority };
      const read = readProject(entry, home, { offline });
      if (!read.ok) return { ...base, error: read.reason };
      const { state } = read;
      const plans = planProgress(state, now).plans.filter(isLive);
      const total = overall(state, plans, now);
      const mail = state.records.filter(
        (r) => r.fm.waits_on === machine.user && ((r.fm.kind === "question" && r.fm.state === "open") || (r.fm.kind === "task" && r.fm.state === "needs-input")),
      );
      return {
        ...base,
        percent: total.percent,
        nothingPlanned: total.nothingPlanned,
        done: total.done,
        inFlight: total.inFlight,
        total: total.total,
        waitingOnUser: mail.length,
        blockingGaps: read.project.gaps ? blockingCount(read.project) : null,
        next: eligibleTasks(state)[0]?.fm.title ?? null,
      };
    });
}

export function startDecision(ctx, state, runnable) {
  const { machine, project, home } = ctx;
  const self = machine.projects.find((p) => p.name === project.project);
  if (!self || machine.maxActiveLanes === null) return { action: "start" };
  let active = machineClaims(state, machine).length;
  const others = [];
  for (const entry of machine.projects) {
    if (entry.name === self.name) continue;
    const read = readProject(entry, home);
    if (!read.ok) continue;
    active += machineClaims(read.state, machine).length;
    const name = read.project.project;
    const free = machine.lanes.filter(
      (l) => l.project === name && l.kind === "server" && claimedTasks(read.state, (by) => by === `${machine.machine}:${l.name}`).length === 0,
    ).length;
    const eligible = read.project.run ? eligibleTasks(read.state, "server").filter((r) => runnable(read.project, r)).length : 0;
    others.push({ name: entry.name, priority: entry.priority, eligible, freeLanes: free });
  }
  return decideStart({ self, others, active, cap: machine.maxActiveLanes });
}
