import { Refused, UsageError } from "./errors.mjs";

export function requireLane(ctx, what) {
  if (!ctx.lane) throw new UsageError(`${what} runs inside a registered lane; see lk lane add`);
  return ctx.lane;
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
