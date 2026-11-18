import { removeActivity } from "../activity.mjs";
import { laneActor, saveLanes } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { claimedTasks } from "../lanes.mjs";

export const meta = {
  usage: "lk lane remove <name>",
  summary: "Unregister a lane (the directory stays)",
  mode: "read",
  options: {},
  lenient: true,
};

export function run(ctx) {
  const [name, ...extra] = ctx.positionals;
  if (!name || extra.length) throw new UsageError("usage: lk lane remove <name>");
  const lane = ctx.machine.lanes.find((l) => l.project === ctx.project.project && l.name === name);
  if (!lane) throw new UsageError(`unknown lane ${name}`);
  const actor = laneActor(ctx.machine, lane);
  const task = claimedTasks(ctx.state, (by) => by === actor)[0];
  if (task) throw new Refused(`lane ${name} has ${task.stem} claimed; land or release it first`);
  saveLanes(ctx.machine.lanes.filter((l) => l !== lane));
  let warning = null;
  try {
    removeActivity(ctx.store, ctx.machine.machine, name);
  } catch (e) {
    warning = `could not delete the lane's activity record: ${e.message.split("\n")[0]}`;
  }
  return { text: `removed lane ${name}; the directory is untouched${warning ? `\nwarning: ${warning}` : ""}`, json: { name, ...(warning ? { warning } : {}) } };
}
