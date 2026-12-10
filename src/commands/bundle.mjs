import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { bundle, movedLine, serialClash, survey } from "../bundle.mjs";
import { getRecord } from "../items.mjs";
import { claimedTasks, ownCheckout, refuseIfDirty, requireKey, requireLane } from "../lanes.mjs";
import { requireFullSet } from "../profile.mjs";
import { laneKind } from "../runner.mjs";
import { refuseUnintegrated } from "./start.mjs";

export const meta = {
  usage: "lk bundle [--plan <key>] [--dry-run]",
  summary: "Inside a free dev lane: merge every ready task in review into the work branch as one gated bundle commit",
  mode: "read",
  options: { plan: { type: "string" }, "dry-run": { type: "boolean" } },
};

const rows = (label, list) => list.map((x) => `${label} ${x.id}: ${x.why}`);

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${meta.usage}`);
  const lane = requireLane(ctx, "lk bundle");
  const work = requireKey(ctx.project.landBranch, "landBranch");
  const plan = ctx.values.plan ?? null;
  if (plan !== null) getRecord(ctx.state, plan, "plan");
  const cwd = lane.path;
  if (ctx.values["dry-run"]) {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    const clash = (r) => serialClash(cwd, ctx.project.serialPaths ?? [], start, tips.get(r.stem));
    const back = ready.filter(clash).map((r) => ({ id: r.stem, why: `changes ${clash(r)}, which changed in ${work} since the branch was cut` }));
    const ids = ready.map((r) => r.stem).filter((id) => !back.some((b) => b.id === id));
    const text = [ids.length ? `would bundle into ${work}, in this order: ${ids.join(", ")}` : "nothing to bundle", ...rows("would send back", back), ...rows("waits", waiting)].join("\n");
    return { text, json: { work, ready: ids, sentBack: back, left: waiting } };
  }
  requireFullSet(ctx.project, "lk bundle");
  if (laneKind(lane) !== "dev") throw new Refused(`lane ${lane.name} is not a dev lane`);
  if (ownCheckout(lane)) throw new Refused(`lane ${lane.name} is the project's own checkout and has no lane branch to build the bundle on`);
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  if (mine) throw new Refused(`lane ${lane.name} has ${mine.stem} claimed`);
  refuseIfDirty(git, cwd);
  git(["fetch", "--quiet", "--prune", "origin"], { cwd });
  refuseUnintegrated(cwd, `lane/${lane.name}`, work);
  const r = bundle(ctx, cwd, { plan });
  // One line, moves of the work branch included: the worker's tick line is this line.
  const moved = r.moved.map((m) => `; ${movedLine(work, m)} (bundle built again on it, ${m.gate} gate green)`).join("");
  const head = r.commit
    ? `bundle ${r.commit.slice(0, 7)} on ${work}: ${r.landed.length} task(s) landed (${r.landed.join(", ")}) after ${r.gates} gate run(s)${moved}`
    : `nothing bundled${r.gates ? ` after ${r.gates} gate run(s)` : ""}`;
  const text = [head, ...rows("sent back", r.sentBack), ...rows("left in review", r.left), ...r.warnings.map((w) => `warning: ${w}`)].join("\n");
  return { text, json: { work, ...r } };
}
