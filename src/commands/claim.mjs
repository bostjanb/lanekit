import { ineligibility } from "../eligibility.mjs";
import { Refused } from "../errors.mjs";
import { getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = { mode: "write", options: { as: { type: "string" } } };

export function run(ctx) {
  const id = oneId(ctx, "lk claim <id> [--as <actor>]");
  const actor = ctx.values.as ?? ctx.actor;
  ctx.store.write((state) => {
    const rec = getRecord(state, id, "task");
    if (rec.fm.state === "claimed") throw new Refused(`lost race: ${id} is claimed by ${rec.fm.claimed_by}`);
    const reasons = ineligibility(state, rec);
    if (reasons.length) throw new Refused(`${id} is not eligible: ${reasons.join("; ")}`);
    const next = updated(rec, { state: "claimed", claimed_by: actor, claimed_at: new Date().toISOString() });
    return saveOne(state, next, `claim(${id}): ${actor}`);
  });
  return { text: `claimed ${id} as ${actor}`, json: { id, claimed_by: actor } };
}
