import fs from "node:fs";
import path from "node:path";
import { editWorkspaceLanes, expandHome, laneEntry, loadMachine, real, samePath, saveLanes } from "../config.mjs";
import { UsageError } from "../errors.mjs";

export const meta = {
  usage: "lk lane add <name> [--path <dir>] [--kind dev|server] [--own [--worker]]",
  summary: "Register an existing checkout as a lane; --own for the project's own checkout, --worker to let lk run work in it",
  mode: "none",
  options: { path: { type: "string" }, kind: { type: "string" }, own: { type: "boolean" }, worker: { type: "boolean" } },
};

export function checkLane(ctx, name, dir, kind) {
  if (!/^[a-z0-9]+$/.test(name ?? "")) throw new UsageError("lane name must match ^[a-z0-9]+$");
  if (!["dev", "server"].includes(kind)) throw new UsageError("--kind must be dev or server");
  const mine = ctx.machine.lanes.filter((l) => l.project === ctx.project.project);
  if (mine.some((l) => l.name === name)) throw new UsageError(`lane ${name} already exists`);
  const clash = ctx.machine.lanes.find((l) => samePath(expandHome(l.path), dir));
  if (clash) throw new UsageError(`${dir} is already lane ${clash.name} of ${clash.project}`);
}

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// A lane inside another lane's directory, or around one, would make the current lane
// ambiguous (SPEC 6.2).
export function refuseNested(ctx, dir) {
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const mine = path.join(real(at), path.relative(at, path.resolve(dir)));
  for (const l of ctx.machine.lanes) {
    const other = real(expandHome(l.path));
    if (inside(mine, other) || inside(other, mine)) throw new UsageError(`${dir} would be ${inside(mine, other) ? "inside" : "around"} lane ${l.name} of ${l.project} (${other})`);
  }
}

// A lane of a workspace with a lanekit.json is recorded there, and only what differs from a
// dev lane at lanes/<name>; elsewhere in the machine file.
export function register(ctx, name, dir, kind, own = false, worker = false) {
  const entry = { project: ctx.project.project, name, path: dir, kind, ...(own ? { own: true } : {}), ...(worker ? { worker: true } : {}) };
  if (ctx.project.fileKind === "workspace") {
    editWorkspaceLanes(ctx.project, (lanes) => {
      const e = laneEntry(ctx.project, entry);
      if (Object.keys(e).length) lanes[name] = e;
      else delete lanes[name];
    });
  } else saveLanes([...loadMachine().fileLanes, entry]);
  return entry;
}

export function run(ctx) {
  const [name, ...extra] = ctx.positionals;
  if (!name || extra.length) throw new UsageError("usage: lk lane add <name> [--path <dir>] [--kind dev|server] [--own [--worker]]");
  const dir = path.resolve(ctx.values.path ?? ctx.project.root);
  const kind = ctx.values.kind ?? "dev";
  checkLane(ctx, name, dir, kind);
  if (!fs.existsSync(dir)) throw new UsageError(`${dir} does not exist`);
  const own = Boolean(ctx.values.own);
  if (own && !samePath(dir, ctx.project.root)) throw new UsageError(`--own is for the project's own checkout, ${ctx.project.root}`);
  const worker = Boolean(ctx.values.worker);
  if (worker && !own) throw new UsageError("--worker is for the project's own checkout, with --own; other lanes are the worker's already");
  const entry = register(ctx, name, dir, kind, own, worker);
  return { text: `added lane ${name} at ${dir}`, json: entry };
}
