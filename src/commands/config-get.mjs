import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { hasProfileName, profilePath } from "../profile.mjs";

export const meta = {
  usage: "lk config get [--machine <name>] [<key>]",
  summary: "Print the project settings, or with --machine that machine's profile, or one key of them, and where they are read from",
  mode: "read",
  options: { machine: { type: "string" } },
};

export function lookup(json, key) {
  return key.split(".").reduce((v, part) => (v !== null && typeof v === "object" ? v[part] : undefined), json);
}

export function run(ctx) {
  const [key, ...rest] = ctx.positionals;
  if (rest.length) throw new UsageError(`usage: ${meta.usage}`);
  const { machine } = ctx.values;
  if (machine !== undefined && !hasProfileName(machine)) throw new UsageError(`${machine} is not a machine name`);
  const file = machine === undefined ? (ctx.project.configFile ?? ctx.project.file) : path.join(ctx.store.dir, profilePath(machine));
  if (machine !== undefined && !fs.existsSync(file)) throw new UsageError(`${machine} has no profile in the store (${profilePath(machine)})`);
  const raw = machine === undefined ? ctx.project.raw : JSON.parse(fs.readFileSync(file, "utf8"));
  const value = key === undefined ? raw : lookup(raw, key);
  if (value === undefined) throw new UsageError(`${key} is not set in ${file}`);
  return { text: JSON.stringify(value, null, 2), json: { source: machine === undefined ? ctx.project.source : "store", file, key: key ?? null, value } };
}
