import { spawnSync } from "node:child_process";
import { Refused } from "./errors.mjs";

export function runCommands(commands, cwd, laneName) {
  for (const command of commands) {
    const line = command.replaceAll("{lane}", laneName ?? "");
    const r = spawnSync("sh", ["-c", line], { cwd, stdio: "inherit" });
    if (r.status !== 0) throw new Refused(`command failed: ${line}`);
  }
}
