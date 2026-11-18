import { Refused, UsageError } from "../errors.mjs";
import { appendSection, getRecord, oneId, saveOne, updated } from "../items.mjs";
import { choiceFields } from "../options.mjs";

const USAGE = "lk block <id> --question <text> [--who <name>] [--option <key>=<text>]... [--default <key>]";

export const meta = {
  usage: USAGE,
  summary: "Move a claimed task to needs-input",
  mode: "write",
  options: { question: { type: "string" }, who: { type: "string" }, option: { type: "string", multiple: true }, default: { type: "string" } },
};

export function blockTask(store, id, question, who, choices = {}) {
  store.write((state) => {
    const rec = getRecord(state, id, "task");
    if (rec.fm.state !== "claimed") throw new Refused(`${id} is ${rec.fm.state}, not claimed`);
    const change = { state: "needs-input", waits_on: who, options: choices.options, recommended: choices.recommended, answer_option: undefined };
    const next = updated(rec, change, appendSection(rec.body, "Question", question));
    return saveOne(state, next, `block(${id}): ${question}`);
  });
}

export function run(ctx) {
  const id = oneId(ctx, USAGE);
  const { question } = ctx.values;
  const who = ctx.values.who ?? "user";
  if (!question) throw new UsageError("--question is required");
  blockTask(ctx.store, id, question, who, choiceFields(ctx.values));
  return { text: `${id} waits on ${who}`, json: { id, waits_on: who } };
}
