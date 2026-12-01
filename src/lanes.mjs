import fs from "node:fs";
import { expandHome, laneActor } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { pathsOverlap } from "./items.mjs";

// Why a lane cannot take work now, or null when it is free: no claim, a clean tree and no
// commit that no remote branch holds (on HEAD or on the lane branch).
function busyReason(ctx, lane, dir) {
  const claim = claimedTasks(ctx.state, (by) => by === laneActor(ctx.machine, lane))[0];
  if (claim) return `${claim.stem} is claimed`;
  if (!fs.existsSync(dir) || gitTry(["rev-parse", "--verify", "-q", "HEAD"], { cwd: dir }).code !== 0) return "it is not a checkout";
  if (git(["status", "--porcelain"], { cwd: dir }).trim() !== "") return "the working tree is dirty";
  const revs = ["HEAD", ...[`refs/heads/lane/${lane.name}`].filter((r) => gitTry(["rev-parse", "--verify", "-q", r], { cwd: dir }).code === 0)];
  const ahead = Number(git(["rev-list", "--count", ...revs, "--not", "--remotes"], { cwd: dir }).trim());
  return ahead > 0 ? `${ahead} commit(s) are not pushed` : null;
}

// Why the lane is not free for the worker, or null (see busyReason).
export function laneBusy(ctx, lane) {
  return busyReason(ctx, lane, expandHome(lane.path));
}

// The dev lanes of this project in the order of the machine file, each with `busy`: why it
// is not free, or null.
export function laneStates(ctx) {
  ctx.state ??= ctx.store.load({ strict: false });
  return ctx.machine.lanes
    .filter((l) => l.project === ctx.project.project && (l.kind ?? "dev") === "dev")
    .map((l) => {
      const dir = expandHome(l.path);
      return { ...l, path: dir, busy: busyReason(ctx, l, dir) };
    });
}

export function freeLane(ctx) {
  return laneStates(ctx).find((l) => l.busy === null) ?? null;
}

// The first free lane that `fits`, or the refusal that says why there is none.
export function requireFreeLane(ctx, fits = () => true) {
  const lanes = laneStates(ctx).filter(fits);
  if (lanes.length === 0) throw new UsageError("no dev lane is registered; see lk lane create");
  const free = lanes.find((l) => l.busy === null);
  if (!free) throw new Refused(`no free lane: ${lanes.map((l) => `${l.name}: ${l.busy}`).join("; ")}`);
  return free;
}

// The command runs in `lane` as if it had been started there.
export function enterLane(ctx, lane) {
  ctx.lane = lane;
  ctx.actor = laneActor(ctx.machine, lane);
  ctx.project.checkout = lane.path;
  return lane;
}

// The lane of this machine and project whose actor is `actor`, or null.
export function laneOfActor(ctx, actor) {
  const lane = ctx.machine.lanes.find((l) => l.project === ctx.project.project && laneActor(ctx.machine, l) === actor);
  return lane ? { ...lane, path: expandHome(lane.path) } : null;
}

// A command that names task `id` runs in the lane of this machine that holds its claim
// (SPEC 6.5). Inside another lane it is refused; at the root it enters that lane. A task no
// lane of this machine holds leaves the command where it is. Returns the holding lane or null.
export function useTaskLane(ctx, id) {
  ctx.state ??= ctx.store.load({ strict: false });
  const rec = ctx.state.byId.get(id);
  const holder = rec?.fm.kind === "task" && rec.fm.state === "claimed" ? laneOfActor(ctx, rec.fm.claimed_by ?? "") : null;
  if (!holder) return null;
  if (!ctx.lane) return enterLane(ctx, holder);
  if (ctx.lane.name !== holder.name) throw new Refused(`${id} is claimed in lane ${holder.name}, not in lane ${ctx.lane.name}: run this in ${holder.path} or at the workspace root`);
  return holder;
}

// For a command that needs a lane: with an id, the lane that holds that task's claim, and
// the task must be claimed there; without one, the current lane (requireLane).
export function requireTaskLane(ctx, id, what) {
  if (id === undefined) return requireLane(ctx, what);
  useTaskLane(ctx, id);
  const rec = ctx.state.byId.get(id);
  if (!rec || rec.fm.kind !== "task") throw new UsageError(`${id}: no such task`);
  const by = rec.fm.state === "claimed" ? rec.fm.claimed_by ?? "" : null;
  if (ctx.lane && by === ctx.actor) return ctx.lane;
  const held = by === null ? `${id} is ${rec.fm.state}` : `${id} is claimed by ${by || "nobody"}`;
  throw new Refused(ctx.lane ? `${held}, not in lane ${ctx.lane.name}` : `${held}, not by a lane of this machine: ${what} runs in the lane that holds the claim`);
}

export function requireLane(ctx, what) {
  if (ctx.lane) return ctx.lane;
  const free = freeLane(ctx);
  throw new UsageError(`${what} runs inside a registered lane; ${free ? `the free lane is ${free.path}` : "no lane is free (lk lane list)"}`);
}

export function requireKey(value, name) {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) {
    throw new UsageError(`lanekit.json: "${name}" is required for this command`);
  }
  return value;
}

export function claimedTasks(state, match) {
  return state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "claimed" && match(r.fm.claimed_by ?? ""));
}

export function machineClaims(state, machine) {
  return claimedTasks(state, (by) => by.startsWith(`${machine.machine}:`));
}

export function refuseIfDirty(gitFn, cwd) {
  if (gitFn(["status", "--porcelain"], { cwd }).trim() !== "") throw new Refused("the working tree is dirty");
}

// A lane registered with --own is the project's own checkout: it works on the work branch
// itself, with no lane/<name> branch.
export function ownCheckout(lane) {
  return lane.own === true;
}

// The worker resets and cleans the lane it works in, so it leaves the project's own
// checkout alone unless the lane is registered with `worker: true`.
export function workerLane(lane) {
  return !ownCheckout(lane) || lane.worker === true;
}

export function currentBranch(cwd) {
  const r = gitTry(["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function changedFiles(cwd) {
  const parts = git(["status", "--porcelain=v1", "-z", "-uall"], { cwd }).split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    files.push(parts[i].slice(3));
    if (/^[RC]/.test(parts[i])) i++;
  }
  return files;
}

// The checkout of the project may hold work of its own: refuse only when it holds changes
// outside the paths of the task (all of them when there is none).
export function refuseOutsidePaths(cwd, task) {
  const outside = changedFiles(cwd).filter((f) => !task || !pathsOverlap([f], task.fm.paths));
  if (outside.length === 0) return;
  const shown = outside.slice(0, 5).join(", ") + (outside.length > 5 ? `, and ${outside.length - 5} more` : "");
  throw new Refused(`the working tree holds changes outside ${task ? `the paths of ${task.stem}` : "any task path"}: ${shown}`);
}

export function requireBranch(ctx, lane, target) {
  const on = currentBranch(lane.path);
  if (on !== target) throw new Refused(`lane ${lane.name} is the project's own checkout and works on ${target}, not on ${on ?? "a detached HEAD"}: check out ${target}`);
}
