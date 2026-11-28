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

export function pickTask(state, id, laneKind, stacked = false, tier = undefined) {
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
  return rec;
}

export function claimTask(store, id, actor, laneKind, stacked = false, tier = undefined) {
  return store.write((state) => {
    const rec = pickTask(state, typeof id === "function" ? id(state) : id, laneKind, stacked, tier);
    const bases = stacked ? stackBases(state, rec) : [];
    const next = updated(rec, { state: "claimed", claimed_by: actor, claimed_at: new Date().toISOString(), stacked_on: bases.length ? bases : undefined });
    return saveOne(state, next, `claim(${rec.stem}): ${actor}`, rec.stem);
  });
}

export function run(ctx) {
  const id = oneId(ctx, "lk claim <id> [--as <actor>] [--stacked]");
  const actor = ctx.values.as ?? ctx.actor;
  if (ctx.values.tier !== undefined) writeSessionTier(ctx.home, ctx.project.project, ctx.values.tier);
  claimTask(ctx.store, id, actor, undefined, Boolean(ctx.values.stacked), ctx.values.tier);
  return { text: `claimed ${id} as ${actor}`, json: { id, claimed_by: actor } };
}
