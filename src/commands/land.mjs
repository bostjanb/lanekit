import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { claimedTasks, machineClaims, refuseIfDirty, requireKey, requireLane } from "../lanes.mjs";
import { runCommands } from "../shell.mjs";
import { markDone } from "./done.mjs";
import { down } from "./down.mjs";

export const meta = {
  mode: "read",
  options: { "no-item": { type: "boolean" }, to: { type: "string" } },
};

const ROUNDS = 3;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function takeLock(home) {
  const file = path.join(home, "locks", "land.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new Refused(`another landing is running (pid ${pid})`);
    fs.rmSync(file, { force: true });
  }
}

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
  runCommands(ctx.project.gate, cwd, ctx.lane.name);
  const pushed = gitTry(["push", "origin", `HEAD:refs/heads/${target}`], { cwd });
  if (pushed.code === 0) return { old, head };
  git(["fetch", "--quiet", "origin"], { cwd });
  if (originSha(cwd, target) === old) throw new UsageError(`git push failed: ${pushed.stderr.trim()}`);
  return null;
}

export function run(ctx) {
  const lane = requireLane(ctx, "lk land");
  const target = ctx.values.to ?? requireKey(ctx.project.integrationBranch, "integrationBranch");
  const cwd = lane.path;
  let id = null;
  if (!ctx.values["no-item"]) {
    const mine = claimedTasks(ctx.state, (by) => by === ctx.actor);
    if (mine.length !== 1) throw new Refused(`lane ${lane.name} has ${mine.length} claimed tasks; land needs exactly one (or --no-item)`);
    id = mine[0].stem;
  }
  refuseIfDirty(git, cwd);
  const release = takeLock(ctx.home);
  let landed = null;
  try {
    for (let round = 0; round < ROUNDS && !landed; round++) landed = landOnce(ctx, cwd, target);
    if (!landed) throw new Refused(`origin/${target} kept moving; gave up after ${ROUNDS} rounds`);
    const range = landed.old ? `${landed.old}..${landed.head}` : landed.head;
    if (id) markDone(ctx.store, id, ctx.actor, { landed: true, commits: range });
    if (ctx.project.services.down.length && machineClaims(ctx.store.load({ strict: false }), ctx.machine).length === 0) {
      down(ctx);
    }
    return { text: `landed ${range} on ${target}`, json: { range, target, id } };
  } finally {
    release();
  }
}
