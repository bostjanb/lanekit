import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { laneActor } from "../config.mjs";
import { claimedTasks, machineClaims, ownCheckout, refuseIfDirty, refuseOutsidePaths, requireBranch, requireFreeLane, requireKey } from "../lanes.mjs";
import { stackBases } from "../eligibility.mjs";
import { writeSessionTier } from "../machine-state.mjs";
import { claimTask, pickTask } from "./claim.mjs";
import { up } from "./up.mjs";

export const meta = {
  usage: "lk start [<id>] [--stacked] [--tier <t>]",
  summary: "Claim a task and reset the lane branch; at the workspace root, in the first free lane",
  mode: "read",
  options: { stacked: { type: "boolean" }, tier: { type: "string" } },
};

export function startLane(ctx, id, { stacked = false, tier = undefined } = {}) {
  const { lane } = ctx;
  const target = requireKey(ctx.project.landBranch, "landBranch");
  const cwd = lane.path;
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  if (mine) throw new Refused(`lane ${lane.name} already has ${mine.stem} claimed`);
  const max = ctx.machine.maxActiveLanes;
  if (max !== null && machineClaims(ctx.state, ctx.machine).length >= max) {
    throw new Refused(`${max} task${max === 1 ? " is" : "s are"} already claimed on this machine (maxActiveLanes)`);
  }
  const own = ownCheckout(lane);
  if (own) requireBranch(ctx, lane, target);
  else refuseIfDirty(git, cwd);
  git(["fetch", "--quiet", "origin"], { cwd });
  const branch = own ? target : `lane/${lane.name}`;
  refuseUnintegrated(cwd, branch, target);
  if (stacked && id === null) throw new Refused("--stacked needs an item id");
  if (stacked && own) throw new Refused(`lane ${lane.name} is the project's own checkout, which has no lane branch to stack on`);
  const rec = pickTask(ctx.state, id, lane.kind ?? "dev", stacked, tier, ctx.machine?.profile ?? null);
  const bases = stacked ? stackBases(ctx.state, rec) : [];
  if (bases.length > 1) throw new Refused(`${rec.stem} would stack on ${bases.length} items; start it from the integration branch once they land`);
  const from = bases.length ? `origin/review/${bases[0]}` : `origin/${target}`;
  if (gitTry(["rev-parse", "--verify", "-q", from], { cwd }).code !== 0) throw new Refused(`${from} does not exist`);
  if (own) refuseOutsidePaths(cwd, rec);
  if (ctx.project.services.up.length) up(ctx);
  if (!own) git(["checkout", "--quiet", "-B", branch, from], { cwd });
  else if (gitTry(["merge", "--ff-only", "--quiet", from], { cwd }).code !== 0) throw new Refused(`${target} cannot move to ${from} with the changes in the working tree`);
  return claimTask(ctx.store, rec.stem, ctx.actor, lane.kind ?? "dev", stacked, tier, ctx.machine?.profile ?? null);
}

export function refuseUnintegrated(cwd, branch, target) {
  if (gitTry(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd }).code !== 0) return;
  const ahead = Number(git(["rev-list", "--count", `origin/${target}..${branch}`], { cwd }).trim());
  if (ahead > 0) throw new Refused(`${branch} has ${ahead} commit(s) not in origin/${target}; land or discard them first`);
}

export function run(ctx) {
  if (ctx.positionals.length > 1) throw new UsageError("usage: lk start [<id>]");
  const lane = ctx.lane ?? requireFreeLane(ctx);
  const at = ctx.lane ? ctx : { ...ctx, lane, actor: laneActor(ctx.machine, lane) };
  if (ctx.values.tier !== undefined) writeSessionTier(ctx.home, ctx.project.project, ctx.values.tier);
  const id = startLane(at, ctx.positionals[0] ?? null, { stacked: Boolean(ctx.values.stacked), tier: ctx.values.tier });
  if (!ctx.lane) {
    process.stderr.write(`claimed ${id} in lane ${lane.name}\n`);
    return { text: lane.path, json: { id, lane: lane.name, path: lane.path, branch: `lane/${lane.name}` } };
  }
  const text = fs.readFileSync(path.join(ctx.store.dir, "items", `${id}.md`), "utf8");
  return { text: text.trimEnd(), json: { id, lane: lane.name, branch: `lane/${lane.name}` } };
}
