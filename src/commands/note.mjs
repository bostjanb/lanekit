import { UsageError } from "../errors.mjs";
import { appendLog, getRecord, saveOne } from "../items.mjs";
import { useTaskLane } from "../lanes.mjs";

const USAGE = "lk note <id> <text>";

export const meta = {
  usage: USAGE,
  summary: "Append a dated line under ## Log of an item",
  mode: "write",
  options: {},
};

export function run(ctx) {
  const [id, ...words] = ctx.positionals;
  const text = words.join(" ").replace(/\s*\n\s*/g, " ").trim();
  if (!id || !text) throw new UsageError(`usage: ${USAGE}`);
  useTaskLane(ctx, id);
  const line = `- ${new Date().toISOString().slice(0, 10)} ${ctx.actor}: ${text}`;
  ctx.store.write((state) => {
    const rec = getRecord(state, id);
    return saveOne(state, { ...rec, body: appendLog(rec.body, line) }, `note(${id}): ${text.length > 60 ? `${text.slice(0, 57)}...` : text}`);
  });
  return { text: `noted ${id}`, json: { id, line } };
}
