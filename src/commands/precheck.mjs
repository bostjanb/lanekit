import { activityOf, setActivity, stageActivity } from "../activity.mjs";
import { Refused } from "../errors.mjs";
import { git } from "../git.mjs";
import { heavyOf } from "../heavy.mjs";
import { saveOne, updated } from "../items.mjs";
import { claimedTasks, requireKey, requireLane } from "../lanes.mjs";
import { precheckValue, runPrecheck } from "../precheck.mjs";

export const meta = {
  usage: "lk precheck",
  summary: "Inside a lane: run the project's precheck commands and record the pass on the claimed task",
  mode: "read",
  options: {},
};

export function run(ctx) {
  const lane = requireLane(ctx, "lk precheck");
  const commands = requireKey(ctx.project.precheck, "precheck");
  const target = ctx.project.landBranch ?? ctx.project.integrationBranch;
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  const before = activityOf(ctx.store.dir, ctx.actor) ?? "idle";
  setActivity(ctx.store, ctx.actor, mine ? `precheck ${mine.stem}` : "precheck");
  let result;
  try {
    result = runPrecheck(commands, lane.path, lane.name, target, heavyOf(ctx));
  } finally {
    if (!result?.ok || !mine) setActivity(ctx.store, ctx.actor, before);
  }
  if (!result.ok) throw new Refused(`precheck failed: ${result.command}${result.tail ? `\n${result.tail}` : ""}`);
  const head = git(["rev-parse", "HEAD"], { cwd: lane.path }).trim();
  if (!mine) return { text: `precheck passed at ${head.slice(0, 7)}; no claimed task, nothing recorded`, json: { passed: true, head, recorded: null } };
  stageActivity(ctx.store, ctx.actor, before);
  recordPrecheck(ctx.store, mine.stem, head);
  return { text: `precheck passed at ${head.slice(0, 7)}; recorded on ${mine.stem}`, json: { passed: true, head, recorded: mine.stem } };
}

export function recordPrecheck(store, id, head) {
  store.write((state) => {
    const rec = state.byId.get(id);
    return saveOne(state, updated(rec, { precheck: precheckValue(new Date(), head) }), `precheck(${id}): passed ${head.slice(0, 7)}`);
  });
}
