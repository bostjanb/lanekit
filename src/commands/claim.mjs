import { eligibleTasks, ineligibility } from "../eligibility.mjs";
import { Refused } from "../errors.mjs";
import { getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk claim <id> [--as <actor>]",
  summary: "Claim an eligible task",
  mode: "write",
  options: { as: { type: "string" } },
};

export function pickTask(state, id, laneKind) {
  if (id === null) {
    const rec = eligibleTasks(state, laneKind)[0];
    if (!rec) throw new Refused("no eligible tasks");
    return rec;
  }
  const rec = getRecord(state, id, "task");
  if (rec.fm.state === "claimed") throw new Refused(`lost race: ${id} is claimed by ${rec.fm.claimed_by}`);
  const reasons = ineligibility(state, rec, laneKind);
  if (reasons.length) throw new Refused(`${id} is not eligible: ${reasons.join("; ")}`);
  return rec;
}

export function claimTask(store, id, actor, laneKind) {
  return store.write((state) => {
    const rec = pickTask(state, id, laneKind);
    const next = updated(rec, { state: "claimed", claimed_by: actor, claimed_at: new Date().toISOString() });
    return saveOne(state, next, `claim(${rec.stem}): ${actor}`, rec.stem);
  });
}

export function run(ctx) {
  const id = oneId(ctx, "lk claim <id> [--as <actor>]");
  const actor = ctx.values.as ?? ctx.actor;
  claimTask(ctx.store, id, actor);
  return { text: `claimed ${id} as ${actor}`, json: { id, claimed_by: actor } };
}
