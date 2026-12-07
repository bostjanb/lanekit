import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { launchd } from "./launchd.mjs";
import { systemd } from "./systemd.mjs";

export function serviceFor(env = process.env) {
  const platform = env.LANEKIT_SERVICE_PLATFORM ?? process.platform;
  if (platform === "linux") return systemd;
  if (platform === "darwin") return launchd;
  throw new UsageError(`lk worker runs as a systemd user service (Linux) or a launchd agent (macOS), not on ${platform}`);
}

const MB = 1024 * 1024;

// The memory cap of the worker's service, in MB, null for none: the profile's, else the
// RAM of the host less 2 GB for the system (at least half of it), and the soft limit 1 GB
// under the hard one (at least three quarters of it).
export function memoryCap(profile, totalMb = Math.floor(os.totalmem() / MB)) {
  if (profile?.memoryMaxMb === 0) return null;
  const max = profile?.memoryMaxMb ?? Math.max(totalMb - 2048, Math.floor(totalMb / 2));
  const high = Math.min(profile?.memoryHighMb ?? Math.max(max - 1024, Math.floor((max * 3) / 4)), max);
  return { high, max };
}

// What the service runs: this node and this lk, in the workspace of the project, with the
// PATH of the shell that installs it, because a service has none of its own.
// The memory cap comes from the machine profile (memoryCap).
export function serviceConfig(ctx, home, env = process.env, profile = null) {
  const keep = { PATH: env.PATH, LANEKIT_HOME: env.LANEKIT_HOME, LANEKIT_MACHINE: env.LANEKIT_MACHINE };
  return {
    home: os.homedir(),
    user: os.userInfo().username,
    uid: process.getuid?.() ?? 0,
    node: process.execPath,
    lk: fs.realpathSync(process.argv[1]),
    workdir: ctx.project.workspace ?? ctx.project.root,
    env: Object.fromEntries(Object.entries(keep).filter(([, v]) => v)),
    logFile: path.join(home, "logs", "worker.log"),
    memory: memoryCap(profile),
    memoryFromProfile: profile?.memoryMaxMb !== undefined || profile?.memoryHighMb !== undefined,
  };
}
