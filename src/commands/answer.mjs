import { Refused, UsageError } from "../errors.mjs";
import { appendSection, getRecord, saveOne, updated } from "../items.mjs";
import { chosen, optionsOf } from "../options.mjs";

export const meta = {
  usage: "lk answer <id> <key or text> [--note <text>]",
  summary: "Answer a question or a needs-input task; an option key selects that option",
  mode: "write",
  options: { note: { type: "string" } },
};

export function answerItem(store, id, text, note = undefined) {
  return store.write((state) => {
    const rec = getRecord(state, id);
    let change;
    if (rec.fm.kind === "question" && rec.fm.state === "open") change = { state: "answered", waits_on: undefined };
    else if (rec.fm.kind === "task" && rec.fm.state === "needs-input") {
      change = { state: "open", waits_on: undefined, claimed_by: undefined, claimed_at: undefined, stacked_on: undefined };
    } else throw new Refused(`${id} is a ${rec.fm.kind} in state ${rec.fm.state}; nothing to answer`);
    const option = chosen(rec.fm, text);
    change.answer_option = option?.key;
    const answer = option ? option.text : text;
    const extra = note?.trim() ? `\n\nNote: ${note.trim()}` : "";
    const next = updated(rec, change, appendSection(rec.body, "Answer", `${answer}${extra}`));
    const keys = optionsOf(rec.fm).map((o) => o.key);
    return saveOne(state, next, `answer(${id}): ${option ? `${option.key}) ` : ""}${answer}`, { id, state: change.state, option: option?.key ?? null, answer, keys });
  });
}

export function answerText(done) {
  const picked = done.option !== null ? `: ${done.option}) ${done.answer}` : done.keys.length ? ` (free text, not one of the options ${done.keys.join(", ")})` : "";
  return `${done.id} -> ${done.state}${picked}`;
}

export function run(ctx) {
  const [id, ...words] = ctx.positionals;
  const text = words.join(" ");
  if (!id || !text) throw new UsageError("usage: lk answer <id> <key or text> [--note <text>]");
  const done = answerItem(ctx.store, id, text, ctx.values.note);
  return { text: answerText(done), json: { id, state: done.state, option: done.option, answer: done.answer } };
}
