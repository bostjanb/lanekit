import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WAITING_EVERY_MS, waitLock, waitLockSync, waitingLine } from "./lock.mjs";

export const HELD_ENV = "LANEKIT_EXCLUSIVE_HELD";
export const HEAVY_LOCK = "heavy";

export const heldNames = (env = process.env) => (env[HELD_ENV] ?? "").split(",").filter(Boolean);

// The locks of the heavy slots: `heavy`, then `heavy-2` and up.
export const slotNames = (slots = 1) => Array.from({ length: slots }, (_, i) => (i === 0 ? HEAVY_LOCK : `${HEAVY_LOCK}-${i + 1}`));

export const heavyOf = (ctx) => ({ home: ctx.home, actor: ctx.actor, project: ctx.project?.project, prefixes: ctx.machine.runner?.heavy ?? [], slots: ctx.machine.profile?.heavySlots ?? 1 });

export const isHeavy = (heavy, line) => Boolean(heavy) && heavy.prefixes.some((p) => line.trim().startsWith(p));

const holderInfo = (heavy, line) => ({ actor: heavy.actor, project: heavy.project, command: line, since: new Date().toISOString() });
const tell = (holder) => process.stderr.write(`${waitingLine(holder)}\n`);

export function envWith(name, env = process.env) {
  return { ...env, [HELD_ENV]: [...heldNames(env), name].join(",") };
}

// Waits for a heavy slot and blocks this process: lk land, lk accept, lk bundle and lk precheck.
// Such a wait can take an hour with nothing else to see, so it is told again every `everyMs`.
export function holdSync(heavy, line, { everyMs = WAITING_EVERY_MS } = {}) {
  if (!isHeavy(heavy, line) || heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const release = waitLockSync(heavy.home, slotNames(heavy.slots), { info: holderInfo(heavy, line), onWait: tell, everyMs });
  return { release, env: envWith(HEAVY_LOCK) };
}

// The same without blocking, for the worker and the shim of an agent. The shim tells it again
// as well, since a gate can wait in it; the worker's lane log has it once.
export async function hold(heavy, line, { onWait = tell, everyMs = onWait === tell ? WAITING_EVERY_MS : null, between } = {}) {
  if (!isHeavy(heavy, line) || heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const release = await waitLock(heavy.home, slotNames(heavy.slots), { info: holderInfo(heavy, line), onWait, everyMs, between });
  return { release, env: envWith(HEAVY_LOCK) };
}

// The lock a command line names at its start: `lk exclusive --name <x> ... -- <command>`.
// A lock taken deeper in the line, or inside a script, cannot be seen.
export function namedLock(line) {
  const words = line.trim().split(/\s+/);
  if (words[0] !== "lk" || words[1] !== "exclusive") return null;
  for (let i = 2; i < words.length && words[i] !== "--"; i++) {
    const name = words[i] === "--name" ? words[i + 1] : words[i].startsWith("--name=") ? words[i].slice("--name=".length) : null;
    if (name != null) return /^[a-z0-9][a-z0-9._-]*$/.test(name) ? name : null;
  }
  return null;
}

// Every heavy slot, in order, whatever the command: no heavy command runs beside it. The
// locks `named` (those the commands run under it name at their start) are taken first, in
// the order given, so the order is that of every other holder: a named lock, then a heavy
// slot. The environment names every lock taken, so a nested lk exclusive does not wait for
// itself.
export async function holdAlone(heavy, line, { onWait = tell, between, named = [] } = {}) {
  if (heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const slots = slotNames(heavy.slots);
  const names = [...new Set([...named.filter((n) => !slots.includes(n)), ...slots])].filter((n) => !heldNames().includes(n));
  const held = [];
  const release = () => held.splice(0).reverse().forEach((r) => r());
  try {
    for (const name of names) held.push(await waitLock(heavy.home, name, { info: holderInfo(heavy, line), onWait, between }));
  } catch (e) {
    release();
    throw e;
  }
  return { release, env: names.reduce((env, name) => envWith(name, env), process.env) };
}

export function runChild(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    const forward = (signal) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const done = (code) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve(code);
    };
    child.on("error", (e) => {
      process.stderr.write(`lk: cannot run ${argv[0]}: ${e.message}\n`);
      done(127);
    });
    child.on("close", (code, signal) => done(code ?? (signal ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9 })[signal] ?? 1) : 1)));
  });
}

// The PATH shim of an agent (SPEC 13.5): one script per first word of the heavy prefixes,
// each running src/shim/heavy-shim.mjs, which waits for the heavy slot like lk precheck.
export const SHIM_ENV = "LANEKIT_HEAVY_SHIM";
const SHIM = fileURLToPath(new URL("./shim/heavy-shim.mjs", import.meta.url));
const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

export const shimNames = (prefixes) => [...new Set(prefixes.map((p) => p.trim().split(/\s+/)[0]).filter((w) => /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(w)))];

function writeAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

// The environment an agent runs in: the shim directory first on PATH, the heavy settings in
// LANEKIT_HEAVY_SHIM, and the heavy slot not marked as held. `envFile` names the variable
// through which the agent sources a file before each shell command (Claude Code:
// CLAUDE_ENV_FILE), so a shell profile that reorders PATH cannot put the shim behind.
export function agentEnv(heavy, dir, env, { envFile = null } = {}) {
  const names = shimNames(heavy?.prefixes ?? []);
  const held = heldNames(env).filter((n) => n !== HEAVY_LOCK);
  const out = { ...env, [HELD_ENV]: held.join(",") };
  if (!held.length) delete out[HELD_ENV];
  if (!names.length) return out;
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) if (!names.includes(name)) fs.rmSync(path.join(dir, name), { force: true });
  for (const name of names) writeAtomic(path.join(dir, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(SHIM)} ${quote(dir)} ${quote(name)} "$@"\n`, 0o755);
  out.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
  out[SHIM_ENV] = JSON.stringify({ home: heavy.home, actor: heavy.actor, project: heavy.project, prefixes: heavy.prefixes, slots: heavy.slots });
  if (envFile) {
    const file = `${dir}.sh`;
    const own = env[envFile] && env[envFile] !== file ? `. ${quote(env[envFile])}\n` : "";
    writeAtomic(file, `${own}export PATH=${quote(dir)}:"$PATH"\n`, 0o644);
    out[envFile] = file;
  }
  return out;
}
