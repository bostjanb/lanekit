import { Refused } from "../errors.mjs";
import { getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk release <id>",
  summary: "Give a claimed task back",
  mode: "write",
  options: {},
};

export function released(state, id) {
  const rec = getRecord(state, id, "task");
  if (rec.fm.state !== "claimed") throw new Refused(`${id} is ${rec.fm.state}, not claimed`);
  return updated(rec, { state: "open", claimed_by: undefined, claimed_at: undefined, stacked_on: undefined });
}

export function run(ctx) {
  const id = oneId(ctx, "lk release <id>");
  ctx.store.write((state) => saveOne(state, released(state, id), `release(${id}): ${state.byId.get(id).fm.title}`));
  return { text: `released ${id}`, json: { id } };
}
