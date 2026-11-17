import { spawnSync } from "node:child_process";
import { Refused } from "./errors.mjs";

export function expandCommand(command, laneName, base) {
  return command.replaceAll("{lane}", laneName ?? "").replaceAll("{base}", base ? `origin/${base}` : "");
}

export function runCommands(commands, cwd, laneName, base) {
  for (const command of commands) {
    const line = expandCommand(command, laneName, base);
    const r = spawnSync("sh", ["-c", line], { cwd, stdio: "inherit" });
    if (r.status !== 0) throw new Refused(`command failed: ${line}`);
  }
}
