import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { claimedTasks, machineClaims, refuseIfDirty, requireKey, requireLane } from "../lanes.mjs";
import { stackBases } from "../eligibility.mjs";
import { writeSessionTier } from "../machine-state.mjs";
import { claimTask, pickTask } from "./claim.mjs";
import { up } from "./up.mjs";

export const meta = {
  usage: "lk start [<id>] [--stacked] [--tier <t>]",
  summary: "Inside a lane: claim a task and reset the lane branch",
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
  refuseIfDirty(git, cwd);
  git(["fetch", "--quiet", "origin"], { cwd });
  const branch = `lane/${lane.name}`;
  refuseUnintegrated(cwd, branch, target);
  if (stacked && id === null) throw new Refused("--stacked needs an item id");
  const rec = pickTask(ctx.state, id, lane.kind ?? "dev", stacked, tier);
  const bases = stacked ? stackBases(ctx.state, rec) : [];
  if (bases.length > 1) throw new Refused(`${rec.stem} would stack on ${bases.length} items; start it from the integration branch once they land`);
  const from = bases.length ? `origin/review/${bases[0]}` : `origin/${target}`;
  if (gitTry(["rev-parse", "--verify", "-q", from], { cwd }).code !== 0) throw new Refused(`${from} does not exist`);
  if (ctx.project.services.up.length) up(ctx);
  git(["checkout", "--quiet", "-B", branch, from], { cwd });
  return claimTask(ctx.store, rec.stem, ctx.actor, lane.kind ?? "dev", stacked, tier);
}

export function refuseUnintegrated(cwd, branch, target) {
  if (gitTry(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd }).code !== 0) return;
  const ahead = Number(git(["rev-list", "--count", `origin/${target}..${branch}`], { cwd }).trim());
  if (ahead > 0) throw new Refused(`${branch} has ${ahead} commit(s) not in origin/${target}; land or discard them first`);
}

export function run(ctx) {
  const lane = requireLane(ctx, "lk start");
  if (ctx.positionals.length > 1) throw new UsageError("usage: lk start [<id>]");
  if (ctx.values.tier !== undefined) writeSessionTier(ctx.home, ctx.project.project, ctx.values.tier);
  const id = startLane(ctx, ctx.positionals[0] ?? null, { stacked: Boolean(ctx.values.stacked), tier: ctx.values.tier });
  const text = fs.readFileSync(path.join(ctx.store.dir, "items", `${id}.md`), "utf8");
  return { text: text.trimEnd(), json: { id, lane: lane.name, branch: `lane/${lane.name}` } };
}
