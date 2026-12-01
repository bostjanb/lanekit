import { removeActivity } from "../activity.mjs";
import fs from "node:fs";
import path from "node:path";
import { editWorkspaceLanes, laneActor, loadMachine, saveLanes } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { claimedTasks } from "../lanes.mjs";

export const meta = {
  usage: "lk lane remove <name>",
  summary: "Unregister a lane (the directory stays; a folder under lanes/ is marked ignored)",
  mode: "read",
  options: {},
  lenient: true,
};

// Takes lane `name` out of the machine file and the workspace lanekit.json. A folder
// lanes/<name> that stays is marked "ignored", so that it is no lane any more.
export function unregister(ctx, name) {
  const { project } = ctx;
  const listed = loadMachine().fileLanes;
  const kept = listed.filter((l) => !(l.project === project.project && l.name === name));
  if (kept.length !== listed.length) saveLanes(kept);
  if (project.fileKind !== "workspace") return;
  const folder = path.join(project.workspace, "lanes", name);
  editWorkspaceLanes(project, (lanes) => {
    if (fs.existsSync(path.join(folder, ".git"))) lanes[name] = { ignored: true };
    else delete lanes[name];
  });
}

export function run(ctx) {
  const [name, ...extra] = ctx.positionals;
  if (!name || extra.length) throw new UsageError("usage: lk lane remove <name>");
  const lane = ctx.machine.lanes.find((l) => l.project === ctx.project.project && l.name === name);
  if (!lane) throw new UsageError(`unknown lane ${name}`);
  const actor = laneActor(ctx.machine, lane);
  const task = claimedTasks(ctx.state, (by) => by === actor)[0];
  if (task) throw new Refused(`lane ${name} has ${task.stem} claimed; land or release it first`);
  unregister(ctx, name);
  let warning = null;
  try {
    removeActivity(ctx.store, ctx.machine.machine, name);
  } catch (e) {
    warning = `could not delete the lane's activity record: ${e.message.split("\n")[0]}`;
  }
  return { text: `removed lane ${name}; the directory is untouched${warning ? `\nwarning: ${warning}` : ""}`, json: { name, ...(warning ? { warning } : {}) } };
}
