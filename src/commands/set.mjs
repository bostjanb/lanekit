import { UsageError } from "../errors.mjs";
import { LIST_KEYS, getRecord, saveOne, splitList, updated } from "../items.mjs";

export const meta = { mode: "write", options: {} };

export function run(ctx) {
  const [id, ...pairs] = ctx.positionals;
  if (!id || pairs.length === 0) throw new UsageError("usage: lk set <id> <key>=<value>...");
  const change = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 1) throw new UsageError(`expected key=value, got "${pair}"`);
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (key === "id" || key === "kind") throw new UsageError(`${key} cannot be changed`);
    change[key] = value === "" ? undefined : LIST_KEYS.includes(key) ? splitList(value) : value;
  }
  ctx.store.write((state) => {
    const rec = getRecord(state, id);
    return saveOne(state, updated(rec, change), `set(${id}): ${pairs.join(" ")}`);
  });
  return { text: `updated ${id}`, json: { id } };
}
