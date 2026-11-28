import { UsageError } from "../errors.mjs";
import { FrontmatterError, parseInlineList } from "../frontmatter.mjs";
import { LIST_KEYS, getRecord, saveOne, splitList, updated } from "../items.mjs";

export const meta = {
  usage: "lk set <id> <key>=<value>...",
  summary: "Edit frontmatter keys; an empty value removes the key",
  mode: "write",
  options: {},
};

function listValue(key, value) {
  if (!value.trim().startsWith("[")) return splitList(value);
  try {
    return parseInlineList(value);
  } catch (e) {
    if (e instanceof FrontmatterError) throw new UsageError(`${key}: ${e.message}`);
    throw e;
  }
}

// One store change, for the command and the console alike.
export function setKeys(state, id, change, label) {
  return saveOne(state, updated(getRecord(state, id), change), `set(${id}): ${label}`, { id });
}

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
    change[key] = value === "" ? undefined : LIST_KEYS.includes(key) ? listValue(key, value) : value;
  }
  ctx.store.write((state) => setKeys(state, id, change, pairs.join(" ")));
  return { text: `updated ${id}`, json: { id } };
}
