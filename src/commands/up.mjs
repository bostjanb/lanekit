import { expandHome, loadProject, useStoreConfig } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { machineClaims, requireKey, requireTaskLane } from "../lanes.mjs";
import { readActive, writeActive } from "../machine-state.mjs";
import { runCommands } from "../shell.mjs";
import { createStore } from "../store.mjs";

export const meta = {
  usage: "lk up [<id>]",
  summary: "Run services.up and record the active project; with an id, in the lane that holds that task's claim",
  mode: "none",
  options: {},
};

function stopOther(ctx, name) {
  const entry = ctx.machine.projects.find((p) => p.name === name);
  if (!entry) throw new UsageError(`active project ${name} is not a workspace of this machine: run lk once in its workspace`);
  const dir = expandHome(entry.path);
  const other = loadProject(dir, dir);
  const store = createStore(other, ctx.home);
  store.sync();
  useStoreConfig(other, store.dir);
  const claims = machineClaims(store.load({ strict: false }), ctx.machine);
  if (claims.length) {
    throw new Refused(`project ${name} has ${claims[0].stem} claimed from this machine; land or release it first`);
  }
  runCommands(requireKey(other.services.down, "services.down"), dir, null);
}

export function up(ctx) {
  const commands = requireKey(ctx.project.services.up, "services.up");
  const active = readActive(ctx.home);
  if (active !== null && active !== ctx.project.project) stopOther(ctx, active);
  runCommands(commands, ctx.lane ? ctx.lane.path : ctx.project.root, ctx.lane?.name);
  writeActive(ctx.home, ctx.project.project);
}

// `lk up <id>` and `lk down <id>` run in the lane that holds the task's claim (SPEC 6.5).
export function taskLaneOf(ctx, what) {
  if (ctx.positionals.length > 1) throw new UsageError(`usage: ${what} [<id>]`);
  if (ctx.positionals.length === 0) return;
  ctx.store.syncForRead();
  requireTaskLane(ctx, ctx.positionals[0], what);
}

export function run(ctx) {
  taskLaneOf(ctx, "lk up");
  up(ctx);
  return { text: `up ${ctx.project.project}`, json: { activeProject: ctx.project.project } };
}
