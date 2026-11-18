import { spawnSync } from "node:child_process";
import { Refused } from "./errors.mjs";
import { holdSync } from "./heavy.mjs";

export function expandCommand(command, laneName, base) {
  return command.replaceAll("{lane}", laneName ?? "").replaceAll("{base}", base ? `origin/${base}` : "");
}

export function runCommands(commands, cwd, laneName, base, heavy = null) {
  for (const command of commands) {
    const line = expandCommand(command, laneName, base);
    const held = holdSync(heavy, line);
    let r;
    try {
      r = spawnSync("sh", ["-c", line], { cwd, stdio: "inherit", env: held.env });
    } finally {
      held.release();
    }
    if (r.status !== 0) throw new Refused(`command failed: ${line}`);
  }
}
