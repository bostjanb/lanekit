import { Refused } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { asList, getRecord, oneId } from "../items.mjs";
import { claimedTasks, enterLane, ownCheckout, refuseIfDirty, requireFreeLane, requireKey, requireLane } from "../lanes.mjs";
import { takeLandLock } from "../lock.mjs";
import { refuseRed } from "../result.mjs";
import { landAndMark } from "./land.mjs";
import { refuseUnintegrated } from "./start.mjs";

export const meta = {
  usage: "lk accept <id> [--force]",
  summary: "Inside a dev lane, or anywhere in the first free one: land the work the runner published for review",
  mode: "read",
  options: { force: { type: "boolean" } },
};

export function run(ctx) {
  if (!ctx.lane && ctx.positionals.length) enterLane(ctx, requireFreeLane(ctx, (l) => !ownCheckout(l)));
  const lane = requireLane(ctx, "lk accept");
  const id = oneId(ctx, "lk accept <id> [--force]");
  const target = requireKey(ctx.project.landBranch, "landBranch");
  if ((lane.kind ?? "dev") !== "dev") throw new Refused(`lane ${lane.name} is not a dev lane`);
  if (ownCheckout(lane)) throw new Refused(`lane ${lane.name} is the project's own checkout and has no lane branch for the review work`);
  const rec = getRecord(ctx.state, id, "task");
  if (rec.fm.state !== "review") throw new Refused(`${id} is ${rec.fm.state}, not review`);
  refuseRed(rec, ctx.values.force);
  // The review branch of a stacked task holds the commits of the tasks under it: landing it
  // would land theirs with it, past their own review and gate.
  const under = asList(rec.fm.stacked_on).filter((on) => ctx.state.byId.get(on)?.fm.state !== "landed");
  if (under.length && !ctx.values.force) {
    const names = under.map((on) => `${on}, which is ${ctx.state.byId.get(on)?.fm.state ?? "missing"}`).join(" and ");
    throw new Refused(`${id} is stacked on ${names}: its review branch holds that work too; land ${under.join(", ")} first, or use --force to land it all with ${id}`);
  }
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  if (mine) throw new Refused(`lane ${lane.name} already has ${mine.stem} claimed`);
  const cwd = lane.path;
  // The lock comes before the fetch and any change to the lane: another landing may be at work in it.
  const release = takeLandLock(ctx.home, ctx.project.project, ctx.actor);
  try {
    refuseIfDirty(git, cwd);
    git(["fetch", "--quiet", "origin"], { cwd });
    const ref = `refs/remotes/origin/review/${id}`;
    if (gitTry(["rev-parse", "--verify", "-q", ref], { cwd }).code !== 0) throw new Refused(`origin/review/${id} does not exist`);
    const branch = `lane/${lane.name}`;
    refuseUnintegrated(cwd, branch, target);
    git(["checkout", "--quiet", "-B", branch, `origin/review/${id}`], { cwd });
    let result;
    try {
      result = landAndMark(ctx, cwd, target, id);
    } catch (e) {
      gitTry(["reset", "--quiet", "--hard"], { cwd });
      gitTry(["checkout", "--quiet", "-B", branch, `origin/${target}`], { cwd });
      throw e;
    }
    const deleted = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
    const warn = deleted.code === 0 ? "" : `\nwarning: could not delete origin/review/${id}: ${deleted.stderr.trim()}`;
    return { text: `${result.text}${warn}`, json: result.json };
  } finally {
    release();
  }
}
