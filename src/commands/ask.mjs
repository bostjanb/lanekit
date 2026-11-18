import { UsageError } from "../errors.mjs";
import { choiceFields } from "../options.mjs";
import {
  asList,
  buildEntries,
  countersText,
  ensureValid,
  getRecord,
  recordText,
  splitList,
  updated,
} from "../items.mjs";

export const meta = {
  usage: "lk ask --title <text> --who <name> [--blocks a,b] [--body <text>] [--option <key>=<text>]... [--default <key>]",
  summary: "Create a question and make the listed items depend on it",
  mode: "write",
  options: {
    title: { type: "string" },
    who: { type: "string" },
    blocks: { type: "string" },
    body: { type: "string" },
    option: { type: "string", multiple: true },
    default: { type: "string" },
  },
};

export function run(ctx) {
  const { title, who, blocks, body } = ctx.values;
  if (ctx.positionals.length) throw new UsageError("usage: lk ask --title ... --who <name> [--blocks a,b]");
  if (!who) throw new UsageError("--who is required");
  const targets = splitList(blocks) ?? [];
  const choices = choiceFields(ctx.values);
  const id = ctx.store.write((state) => {
    const built = buildEntries(state, [{ kind: "question", title, waits_on: who, ...choices, body }]);
    const question = built.records[0];
    const blocked = targets.map((t) => {
      const rec = getRecord(state, t);
      return updated(rec, { depends_on: [...asList(rec.fm.depends_on), question.stem] });
    });
    ensureValid(state, [question, ...blocked]);
    const writes = { "counters.json": countersText(built.counters), [question.file]: recordText(question) };
    for (const r of blocked) writes[r.file] = recordText(r);
    return { writes, message: `ask(${question.stem}): ${title}`, result: question.stem };
  });
  return { text: id, json: { id } };
}
