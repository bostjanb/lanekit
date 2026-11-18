import { eligibleTasks, ineligibility, stackableBases } from "../eligibility.mjs";
import { Refused } from "../errors.mjs";
import { getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk claim <id> [--as <actor>] [--stacked]",
  summary: "Claim an eligible task",
  mode: "write",
  options: { as: { type: "string" }, stacked: { type: "boolean" } },
};

export function pickTask(state, id, laneKind, stacked = false) {
  if (id === null) {
    const rec = eligibleTasks(state, laneKind)[0];
    if (!rec) throw new Refused("no eligible tasks");
    return rec;
  }
  const rec = getRecord(state, id, "task");
  if (rec.fm.state === "claimed") throw new Refused(`lost race: ${id} is claimed by ${rec.fm.claimed_by}`);
  const reasons = ineligibility(state, rec, laneKind, { stacked });
  if (reasons.length) throw new Refused(`${id} is not eligible: ${reasons.join("; ")}`);
  return rec;
}

export function claimTask(store, id, actor, laneKind, stacked = false) {
  return store.write((state) => {
    const rec = pickTask(state, id, laneKind, stacked);
    const bases = stacked ? stackableBases(state, rec) : [];
    const next = updated(rec, { state: "claimed", claimed_by: actor, claimed_at: new Date().toISOString(), stacked_on: bases.length ? bases : undefined });
    return saveOne(state, next, `claim(${rec.stem}): ${actor}`, rec.stem);
  });
}

export function run(ctx) {
  const id = oneId(ctx, "lk claim <id> [--as <actor>] [--stacked]");
  const actor = ctx.values.as ?? ctx.actor;
  claimTask(ctx.store, id, actor, undefined, Boolean(ctx.values.stacked));
  return { text: `claimed ${id} as ${actor}`, json: { id, claimed_by: actor } };
}
