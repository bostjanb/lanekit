import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { claimedTasks, machineClaims, refuseIfDirty, requireKey, requireLane } from "../lanes.mjs";
import { claimTask, pickTask } from "./claim.mjs";
import { up } from "./up.mjs";

export const meta = {
  usage: "lk start [<id>]",
  summary: "Inside a lane: claim a task and reset the lane branch",
  mode: "read",
  options: {},
};

export function startLane(ctx, id) {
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
  pickTask(ctx.state, id, lane.kind ?? "dev");
  if (ctx.project.services.up.length) up(ctx);
  git(["checkout", "--quiet", "-B", branch, `origin/${target}`], { cwd });
  return claimTask(ctx.store, id, ctx.actor, lane.kind ?? "dev");
}

export function refuseUnintegrated(cwd, branch, target) {
  if (gitTry(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd }).code !== 0) return;
  const ahead = Number(git(["rev-list", "--count", `origin/${target}..${branch}`], { cwd }).trim());
  if (ahead > 0) throw new Refused(`${branch} has ${ahead} commit(s) not in origin/${target}; land or discard them first`);
}

export function run(ctx) {
  const lane = requireLane(ctx, "lk start");
  if (ctx.positionals.length > 1) throw new UsageError("usage: lk start [<id>]");
  const id = startLane(ctx, ctx.positionals[0] ?? null);
  const text = fs.readFileSync(path.join(ctx.store.dir, "items", `${id}.md`), "utf8");
  return { text: text.trimEnd(), json: { id, lane: lane.name, branch: `lane/${lane.name}` } };
}
