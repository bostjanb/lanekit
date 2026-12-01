import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { heavyOf } from "../heavy.mjs";
import { saveOne, updated } from "../items.mjs";
import { claimedTasks, requireKey, requireTaskLane } from "../lanes.mjs";
import { precheckValue, runPrecheck } from "../precheck.mjs";

export const meta = {
  usage: "lk precheck [<id>]",
  summary: "Inside a lane, or with the id of its claimed task anywhere: run the project's precheck commands and record the pass on the claimed task",
  mode: "read",
  options: {},
};

export function run(ctx) {
  if (ctx.positionals.length > 1) throw new UsageError(`usage: ${meta.usage}`);
  const lane = requireTaskLane(ctx, ctx.positionals[0], "lk precheck");
  const commands = requireKey(ctx.project.precheck, "precheck");
  const target = ctx.project.landBranch ?? ctx.project.integrationBranch;
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  const result = runPrecheck(commands, lane.path, lane.name, target, heavyOf(ctx));
  if (!result.ok) throw new Refused(`precheck failed: ${result.command}${result.tail ? `\n${result.tail}` : ""}`);
  const head = git(["rev-parse", "HEAD"], { cwd: lane.path }).trim();
  if (!mine) return { text: `precheck passed at ${head.slice(0, 7)}; no claimed task, nothing recorded`, json: { passed: true, head, recorded: null } };
  recordPrecheck(ctx.store, mine.stem, head);
  return { text: `precheck passed at ${head.slice(0, 7)}; recorded on ${mine.stem}`, json: { passed: true, head, recorded: mine.stem } };
}

export function recordPrecheck(store, id, head) {
  store.write((state) => {
    const rec = state.byId.get(id);
    return saveOne(state, updated(rec, { precheck: precheckValue(new Date(), head) }), `precheck(${id}): passed ${head.slice(0, 7)}`);
  });
}
