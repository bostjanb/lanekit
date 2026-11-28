import fs from "node:fs";
import path from "node:path";
import { parseStoreConfig, STORE_CONFIG } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";

const USAGE = "lk config set <key> <value> | lk config set <key> --unset";

export const meta = {
  usage: USAGE,
  summary: "Change one project setting in the store by dotted key; the value is JSON, or a plain string",
  mode: "write",
  options: { unset: { type: "boolean" } },
};

function parseValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A copy of `json` with the dotted key set, or removed when value is undefined.
export function assign(json, key, value) {
  const parts = key.split(".");
  if (parts.some((p) => p === "" || p === "__proto__")) throw new UsageError(`${key} is not a key`);
  const out = structuredClone(json);
  let at = out;
  for (const part of parts.slice(0, -1)) {
    if (at[part] === undefined) {
      if (value === undefined) return out;
      at[part] = {};
    }
    if (at[part] === null || typeof at[part] !== "object" || Array.isArray(at[part])) throw new UsageError(`${key}: ${part} is not an object`);
    at = at[part];
  }
  if (value === undefined) delete at[parts.at(-1)];
  else at[parts.at(-1)] = value;
  return out;
}

export function run(ctx) {
  const { project, store, values, positionals } = ctx;
  const unset = values.unset === true;
  if (positionals.length !== (unset ? 1 : 2)) throw new UsageError(`usage: ${USAGE}`);
  if (project.source !== "store") throw new Refused(`the settings are in ${project.file}: edit that file, or move them into the store with lk config migrate`);
  const [key, text] = positionals;
  const changed = store.write(() => {
    const before = fs.readFileSync(path.join(store.dir, STORE_CONFIG), "utf8");
    const after = `${JSON.stringify(assign(JSON.parse(before), key, unset ? undefined : parseValue(text)), null, 2)}\n`;
    parseStoreConfig(store.dir, project, after);
    return { writes: { [STORE_CONFIG]: after }, message: `config: ${unset ? "unset" : "set"} ${key} (${ctx.actor})`, result: JSON.stringify(JSON.parse(before)) !== JSON.stringify(JSON.parse(after)) };
  });
  return { text: changed ? `${unset ? "unset" : "set"} ${key}` : "unchanged", json: { key, changed } };
}
