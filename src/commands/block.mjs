import { Refused, UsageError } from "../errors.mjs";
import { appendSection, getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk block <id> --question <text> [--who <name>]",
  summary: "Move a claimed task to needs-input",
  mode: "write",
  options: { question: { type: "string" }, who: { type: "string" } },
};

export function blockTask(store, id, question, who) {
  store.write((state) => {
    const rec = getRecord(state, id, "task");
    if (rec.fm.state !== "claimed") throw new Refused(`${id} is ${rec.fm.state}, not claimed`);
    const next = updated(rec, { state: "needs-input", waits_on: who }, appendSection(rec.body, "Question", question));
    return saveOne(state, next, `block(${id}): ${question}`);
  });
}

export function run(ctx) {
  const id = oneId(ctx, "lk block <id> --question <text> [--who <name>]");
  const { question } = ctx.values;
  const who = ctx.values.who ?? "user";
  if (!question) throw new UsageError("--question is required");
  blockTask(ctx.store, id, question, who);
  return { text: `${id} waits on ${who}`, json: { id, waits_on: who } };
}
