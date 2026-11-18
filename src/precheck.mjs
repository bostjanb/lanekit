import { spawnSync } from "node:child_process";
import { expandCommand } from "./shell.mjs";
import { holdSync } from "./heavy.mjs";

export const TAIL_LINES = 40;
export const PRECHECK_VALUE = /^passed \d{4}-\d{2}-\d{2}T\S+ [0-9a-f]{7,40}$/;

export function tailOf(text, n = TAIL_LINES) {
  return text.replace(/\s+$/, "").split("\n").slice(-n).join("\n").replace(/^\n+/, "");
}

export const precheckValue = (at, sha) => `passed ${at.toISOString()} ${sha}`;

export const hasPassed = (rec, sha) => typeof rec.fm.precheck === "string" && PRECHECK_VALUE.test(rec.fm.precheck) && rec.fm.precheck.endsWith(` ${sha}`) && sha.length >= 7;

export function runPrecheck(commands, cwd, laneName, base, heavy) {
  for (const command of commands) {
    const line = expandCommand(command, laneName, base);
    const held = holdSync(heavy, line);
    let r;
    try {
      r = spawnSync("sh", ["-c", `exec 2>&1; ${line}`], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: held.env });
    } finally {
      held.release();
    }
    if (r.status !== 0) return { ok: false, command: line, tail: tailOf(r.stdout ?? "") };
  }
  return { ok: true };
}
