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

// What the service runs: this node and this lk, in the workspace of the project, with the
// PATH of the shell that installs it, because a service has none of its own.
export function serviceConfig(ctx, home, env = process.env) {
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
  };
}
