import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { runCommands } from "../shell.mjs";
import { checkLane, register } from "./lane-add.mjs";

export const meta = {
  usage: "lk lane create <name> [--kind dev|server] [--path <dir>]",
  summary: "Clone the project, run lane setup, register the lane",
  mode: "none",
  options: { path: { type: "string" }, kind: { type: "string" } },
};

export function run(ctx) {
  const [name, ...extra] = ctx.positionals;
  if (!name || extra.length) throw new UsageError("usage: lk lane create <name> [--kind dev|server] [--path <dir>]");
  const dir = path.resolve(ctx.values.path ?? `${ctx.project.root}-lane-${name}`);
  const kind = ctx.values.kind ?? "dev";
  checkLane(ctx, name, dir, kind);
  if (fs.existsSync(dir)) throw new UsageError(`${dir} already exists`);
  const origin = git(["remote", "get-url", "origin"], { cwd: ctx.project.root }).trim();
  git(["clone", "--quiet", origin, dir]);
  for (const file of ctx.project.lane.copy) {
    const from = path.join(ctx.project.root, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(dir, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
  }
  try {
    runCommands(ctx.project.lane.setup, dir, name);
  } catch (e) {
    throw new Refused(`${e.message}; the clone at ${dir} is not registered`);
  }
  const entry = register(ctx, name, dir, kind);
  return { text: `created lane ${name} at ${dir}`, json: entry };
}
