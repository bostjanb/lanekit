import { UsageError } from "../errors.mjs";

export const meta = {
  usage: "lk config get [<key>]",
  summary: "Print the project settings, or one of them by dotted key, and where they are read from",
  mode: "read",
  options: {},
};

export function lookup(json, key) {
  return key.split(".").reduce((v, part) => (v !== null && typeof v === "object" ? v[part] : undefined), json);
}

export function run(ctx) {
  const [key, ...rest] = ctx.positionals;
  if (rest.length) throw new UsageError(`usage: ${meta.usage}`);
  const file = ctx.project.configFile ?? ctx.project.file;
  const value = key === undefined ? ctx.project.raw : lookup(ctx.project.raw, key);
  if (value === undefined) throw new UsageError(`${key} is not set in ${file}`);
  return { text: JSON.stringify(value, null, 2), json: { source: ctx.project.source, file, key: key ?? null, value } };
}
