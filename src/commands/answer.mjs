import { Refused, UsageError } from "../errors.mjs";
import { appendSection, getRecord, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk answer <id> <text>",
  summary: "Answer a question or a needs-input task",
  mode: "write",
  options: {},
};

export function run(ctx) {
  const [id, ...words] = ctx.positionals;
  const text = words.join(" ");
  if (!id || !text) throw new UsageError("usage: lk answer <id> <text>");
  const to = ctx.store.write((state) => {
    const rec = getRecord(state, id);
    let change;
    if (rec.fm.kind === "question" && rec.fm.state === "open") change = { state: "answered", waits_on: undefined };
    else if (rec.fm.kind === "task" && rec.fm.state === "needs-input") {
      change = { state: "open", waits_on: undefined, claimed_by: undefined, claimed_at: undefined, stacked_on: undefined };
    } else throw new Refused(`${id} is a ${rec.fm.kind} in state ${rec.fm.state}; nothing to answer`);
    const next = updated(rec, change, appendSection(rec.body, "Answer", text));
    return saveOne(state, next, `answer(${id}): ${text}`, change.state);
  });
  return { text: `${id} -> ${to}`, json: { id, state: to } };
}
