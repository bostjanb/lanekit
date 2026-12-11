import { needsRefusal } from "../capabilities.mjs";
import { eligibleTasks, ineligibility, stackBases } from "../eligibility.mjs";
import { Refused } from "../errors.mjs";
import { getRecord, oneId, saveOne, updated } from "../items.mjs";
import { writeSessionTier } from "../machine-state.mjs";
import { refuseTier, tierRank } from "../tiers.mjs";

export const meta = {
  usage: "lk claim <id> [--as <actor>] [--stacked] [--tier <t>]",
  summary: "Claim an eligible task",
  mode: "write",
  options: { as: { type: "string" }, stacked: { type: "boolean" }, tier: { type: "string" } },
};

export function pickTask(state, id, laneKind, stacked = false, tier = undefined, profile = undefined) {
  if (id === null) {
    const rec = eligibleTasks(state, laneKind).find((r) => tier === undefined || r.fm.tier === undefined || tierRank(state.config, r.fm.tier) <= tierRank(state.config, tier));
    if (!rec) throw new Refused(tier === undefined ? "no eligible tasks" : `no eligible tasks for tier ${tier}`);
    return rec;
  }
  const rec = getRecord(state, id, "task");
  if (rec.fm.state === "claimed") throw new Refused(`lost race: ${id} is claimed by ${rec.fm.claimed_by}`);
  const reasons = ineligibility(state, rec, laneKind, { stacked });
  if (reasons.length) throw new Refused(`${id} is not eligible: ${reasons.join("; ")}`);
  refuseTier(state.config, rec, tier);
  if (profile !== undefined) {
    const refusal = needsRefusal(profile, rec);
    if (refusal !== null) throw new Refused(`${rec.stem} ${refusal}`);
  }
  return rec;
}

// The tasks a claim stacks on (SPEC 3): none for a plain claim; for a stacked one every base
// of the task, or what `rule` gives. The worker passes its narrower rule there, which throws
// a refusal for a task it does not stack (SPEC 8.3).
export function claimBases(state, rec, stacked, rule = null) {
  if (!stacked) return [];
  return rule ? rule(state, rec) : stackBases(state, rec);
}

export function claimTask(store, id, actor, laneKind, stacked = false, tier = undefined, profile = undefined, rule = null) {
  return store.write((state) => {
    const rec = pickTask(state, typeof id === "function" ? id(state) : id, laneKind, stacked, tier, profile);
    const bases = claimBases(state, rec, stacked, rule);
    const next = updated(rec, { state: "claimed", claimed_by: actor, claimed_at: new Date().toISOString(), stacked_on: bases.length ? bases : undefined });
    return saveOne(state, next, `claim(${rec.stem}): ${actor}`, rec.stem);
  });
}

export function run(ctx) {
  const id = oneId(ctx, "lk claim <id> [--as <actor>] [--stacked]");
  const actor = ctx.values.as ?? ctx.actor;
  if (ctx.values.tier !== undefined) writeSessionTier(ctx.home, ctx.project.project, ctx.values.tier);
  claimTask(ctx.store, id, actor, undefined, Boolean(ctx.values.stacked), ctx.values.tier, ctx.machine?.profile ?? null);
  return { text: `claimed ${id} as ${actor}`, json: { id, claimed_by: actor } };
}
