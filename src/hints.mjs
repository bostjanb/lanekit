import { branchKey, howToSet, laneActor } from "./config.mjs";
import { eligibleTasks } from "./eligibility.mjs";
import { readSessionTier } from "./machine-state.mjs";
import { mergeVerdicts, resolveTargets } from "./merged.mjs";
import { plural } from "./term.mjs";
import { agentOf } from "./tiers.mjs";
import { settingsChange } from "./workspace.mjs";
import { checkout } from "./commands/reconcile.mjs";

export const MAX_HINTS = 3;

// The hints of the dashboard, from facts alone, in this order and at most MAX_HINTS:
//   merged     count of review tasks whose work the target branches hold
//   questions  count of items waiting on the owner
//   changed    { keys, subject } when the gate or the precheck changed in the store in the last day
//   missing    [{ key, branch, fix }] configured branches that origin does not have
//   tier       { tier, count, lane } when every eligible task is above the last session's tier
export function hints({ merged = 0, questions = 0, changed = null, missing = [], tier = null }) {
  const out = [];
  if (merged > 0) out.push(`${merged} in review ${merged === 1 ? "is" : "are"} merged: lk reconcile --apply`);
  if (questions > 0) out.push(`${plural(questions, "question")} ${questions === 1 ? "waits" : "wait"} on you: lk ui`);
  if (changed) out.push(`${changed.keys.join(" and ")} changed in the last day (${changed.subject}): lk config get ${changed.keys[0]}`);
  for (const m of missing) out.push(`${m.key} ${m.branch} is not on origin: name a branch that exists${m.fix ? ` (${m.fix})` : " in lanekit.json"}`);
  if (tier) out.push(`only ${tier.tier} tasks are eligible (${tier.count}): start a ${tier.tier} session${tier.lane ? ` in lane ${tier.lane}` : ""}`);
  return out.slice(0, MAX_HINTS);
}

// Every eligible task needs a stronger session than the last one that claimed here: the
// lowest such tier, how many tasks it has, and a lane of this machine that holds no claim.
export function tierFact(state, machine, project, lastTier, laneKind) {
  const { tiers } = agentOf(state.config);
  const last = tiers.indexOf(lastTier);
  const eligible = eligibleTasks(state, laneKind);
  if (last < 0 || !eligible.length) return null;
  const ranks = eligible.map((r) => (r.fm.tier === undefined ? -1 : tiers.indexOf(r.fm.tier)));
  if (ranks.some((x) => x <= last)) return null;
  const low = Math.min(...ranks);
  const busy = new Set(state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "claimed").map((r) => r.fm.claimed_by));
  const free = machine.lanes.find((l) => l.project === project && !busy.has(laneActor(machine, l)));
  return { tier: tiers[low], count: ranks.filter((x) => x === low).length, lane: free?.name ?? null };
}

// The configured branches among `missing`, each under the key that names it.
export function missingBranches(project, missing) {
  const { landBranch, integrationBranch } = project;
  const roles = (b) => [b === landBranch ? "work" : null, b === integrationBranch ? "base" : null].filter(Boolean);
  return missing.map((branch) => ({
    key: roles(branch).map((r) => branchKey(project, r)).join(" and "),
    branch,
    fix: project.source === "store" ? howToSet(project, branchKey(project, roles(branch)[0]), "<branch>") : null,
  }));
}

// What git knows, from the refs of the last fetch (nothing is fetched here). Without a
// checkout of the project there is nothing to say.
function gitFacts(ctx) {
  let cwd;
  try {
    cwd = checkout(ctx);
  } catch {
    return { merged: 0, missing: [] };
  }
  const { landBranch, integrationBranch } = ctx.project;
  const { targets, missing } = resolveTargets(cwd, [landBranch, integrationBranch]);
  return {
    merged: mergeVerdicts(cwd, ctx.state.records, targets).filter((v) => v.verdict === "merged").length,
    missing: missingBranches(ctx.project, missing),
  };
}

export function hintFacts(ctx, questions) {
  const { state, machine, project, home, lane } = ctx;
  return { ...gitFacts(ctx), questions, changed: project.source === "store" ? settingsChange(ctx.store.dir) : null, tier: tierFact(state, machine, project.project, readSessionTier(home, project.project), lane ? (lane.kind ?? "dev") : undefined) };
}
