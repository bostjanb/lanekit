import fs from "node:fs";
import path from "node:path";
import { expandHome, laneCheckouts, mainCheckout } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { runCommands } from "../shell.mjs";
import { checkLane, refuseNested, register } from "./lane-add.mjs";
import { unregister } from "./lane-remove.mjs";

export const meta = {
  usage: "lk lane create <name> [--kind dev|server] [--path <dir>]",
  summary: "Clone the project, run lane setup, register the lane",
  mode: "none",
  options: { path: { type: "string" }, kind: { type: "string" } },
};

// The project directory: the machine file's projects entry when there is one, so that a
// lane created from inside another lane is still placed beside the project.
export function projectDir(ctx) {
  const entry = ctx.machine.projects.find((p) => p.name === ctx.project.project);
  return entry ? path.resolve(expandHome(entry.path)) : ctx.project.root;
}

export function lanePath(ctx, name) {
  if (ctx.project.workspace && ctx.project.source !== "file" && ctx.project.raw?.lane?.pathTemplate === undefined) return path.join(ctx.project.workspace, "lanes", name);
  const base = projectDir(ctx);
  const vars = { parent: path.dirname(base), dir: path.basename(base), project: ctx.project.project, lane: name };
  return path.resolve(base, expandHome(ctx.project.lane.pathTemplate.replace(/\{(parent|project|dir|lane)\}/g, (_, k) => vars[k])));
}

// The checkout that gives the origin and the lane.copy files: the main checkout, else the
// current lane, else the first lane of the project.
function cloneSource(ctx) {
  const source = mainCheckout(ctx.project) ?? ctx.lane?.path ?? laneCheckouts(ctx.project, ctx.machine)[0];
  if (!source) throw new UsageError(`the project has no main checkout (${ctx.project.root} is the workspace folder) and no lane to clone from: clone the repository and register it with lk lane add`);
  return source;
}

export function run(ctx) {
  const [name, ...extra] = ctx.positionals;
  if (!name || extra.length) throw new UsageError("usage: lk lane create <name> [--kind dev|server] [--path <dir>]");
  const dir = path.resolve(ctx.values.path ?? lanePath(ctx, name));
  const kind = ctx.values.kind ?? "dev";
  checkLane(ctx, name, dir, kind);
  refuseNested(ctx, dir);
  if (fs.existsSync(dir)) throw new UsageError(`${dir} already exists`);
  const source = cloneSource(ctx);
  const origin = git(["remote", "get-url", "origin"], { cwd: source }).trim();
  git(["clone", "--quiet", origin, dir]);
  for (const file of ctx.project.lane.copy) {
    const from = path.join(source, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(dir, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
  }
  try {
    runCommands(ctx.project.lane.setup, dir, name);
  } catch (e) {
    unregister(ctx, name);
    throw new Refused(`${e.message}; the clone at ${dir} is not registered`);
  }
  const entry = register(ctx, name, dir, kind);
  return { text: `created lane ${name} at ${dir}`, json: entry };
}
