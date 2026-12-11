import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { claimedTasks, machineClaims, ownCheckout, refuseIfDirty, refuseOutsidePaths, requireBranch, requireKey, requireTaskLane } from "../lanes.mjs";
import { takeLandLock } from "../lock.mjs";
import { heavyOf } from "../heavy.mjs";
import { requireFullSet } from "../profile.mjs";
import { runCommands } from "../shell.mjs";
import { refuseRed } from "../result.mjs";
import { markDone, reminderLines } from "./done.mjs";
import { down } from "./down.mjs";

export const meta = {
  usage: "lk land [<id>] [--no-item] [--to <branch>] [--force]",
  summary: "Inside a lane, or with the id of its claimed task anywhere: rebase, gate, push, mark the task landed",
  mode: "read",
  options: { "no-item": { type: "boolean" }, to: { type: "string" }, force: { type: "boolean" } },
};

const ROUNDS = 3;

function originSha(cwd, target) {
  const r = gitTry(["rev-parse", "--verify", "-q", `refs/remotes/origin/${target}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

function landOnce(ctx, cwd, target) {
  git(["fetch", "--quiet", "origin"], { cwd });
  const old = originSha(cwd, target);
  if (old !== null) {
    const r = gitTry(["rebase", "--quiet", old], { cwd });
    if (r.code !== 0) {
      const files = git(["diff", "--name-only", "--diff-filter=U"], { cwd }).trim().split("\n").filter(Boolean);
      gitTry(["rebase", "--abort"], { cwd });
      throw new Refused(`rebase onto origin/${target} conflicts, rebase aborted: ${files.join(", ") || r.stderr.trim()}`);
    }
  }
  const head = git(["rev-parse", "HEAD"], { cwd }).trim();
  if (head === old) throw new Refused("nothing to land");
  runCommands(ctx.project.gate, cwd, ctx.lane.name, target, heavyOf(ctx));
  const pushed = gitTry(["push", "origin", `HEAD:refs/heads/${target}`], { cwd });
  if (pushed.code === 0) return { old, head };
  git(["fetch", "--quiet", "origin"], { cwd });
  if (originSha(cwd, target) === old) throw new UsageError(`git push failed: ${pushed.stderr.trim()}`);
  return null;
}

// Lands the head of `cwd` and marks the task. The caller holds the landing lock.
export function landAndMark(ctx, cwd, target, id) {
  let landed = null;
  for (let round = 0; round < ROUNDS && !landed; round++) landed = landOnce(ctx, cwd, target);
  if (!landed) throw new Refused(`origin/${target} kept moving; gave up after ${ROUNDS} rounds`);
  const range = landed.old ? `${landed.old}..${landed.head}` : landed.head;
  const openGaps = id ? markDone(ctx.store, id, ctx.actor, { landed: true, commits: range, force: ctx.values.force, user: ctx.machine.user }).openGaps : [];
  if (ctx.project.services.down.length && machineClaims(ctx.store.load({ strict: false }), ctx.machine).length === 0) {
    down(ctx);
  }
  return { text: [`landed ${range} on ${target}`, ...reminderLines(id, openGaps)].join("\n"), json: { range, target, id, openGaps } };
}

export function run(ctx) {
  if (ctx.positionals.length > 1) throw new UsageError(`usage: ${meta.usage}`);
  const named = ctx.positionals[0];
  if (named !== undefined && ctx.values["no-item"]) throw new UsageError("--no-item lands no task; it takes no id");
  const lane = requireTaskLane(ctx, named, "lk land");
  requireFullSet(ctx.project, "lk land");
  const target = ctx.values.to ?? requireKey(ctx.project.landBranch, "landBranch");
  if (target === ctx.project.integrationBranch && ctx.project.landBranch !== target) {
    throw new Refused(`landBranch is ${ctx.project.landBranch}; ${target} is only changed by a merge request`);
  }
  const own = ownCheckout(lane);
  if (own) requireBranch(ctx, lane, target);
  let id = null;
  let task = null;
  if (!ctx.values["no-item"]) {
    const mine = named !== undefined ? [ctx.state.byId.get(named)] : claimedTasks(ctx.state, (by) => by === ctx.actor);
    if (mine.length !== 1) throw new Refused(`lane ${lane.name} has ${mine.length} claimed tasks; land needs exactly one (or --no-item)`);
    id = mine[0].stem;
    task = mine[0];
    refuseRed(task, ctx.values.force);
  }
  if (own) refuseOutsidePaths(lane.path, task);
  refuseIfDirty(git, lane.path);
  const release = takeLandLock(ctx.home, ctx.project.project, ctx.actor);
  try {
    return landAndMark(ctx, lane.path, target, id);
  } finally {
    release();
  }
}
