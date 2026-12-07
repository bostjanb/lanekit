import { waitLock, waitLockSync, waitingLine } from "./lock.mjs";

export const HELD_ENV = "LANEKIT_EXCLUSIVE_HELD";
export const HEAVY_LOCK = "heavy";

export const heldNames = (env = process.env) => (env[HELD_ENV] ?? "").split(",").filter(Boolean);

// The locks of the heavy slots: `heavy`, then `heavy-2` and up.
export const slotNames = (slots = 1) => Array.from({ length: slots }, (_, i) => (i === 0 ? HEAVY_LOCK : `${HEAVY_LOCK}-${i + 1}`));

export const heavyOf = (ctx) => ({ home: ctx.home, actor: ctx.actor, prefixes: ctx.machine.runner?.heavy ?? [], slots: ctx.machine.profile?.heavySlots ?? 1 });

export const isHeavy = (heavy, line) => Boolean(heavy) && heavy.prefixes.some((p) => line.trim().startsWith(p));

const holderInfo = (heavy, line) => ({ actor: heavy.actor, command: line, since: new Date().toISOString() });
const tell = (holder) => process.stderr.write(`${waitingLine(holder)}\n`);

export function envWith(name, env = process.env) {
  return { ...env, [HELD_ENV]: [...heldNames(env), name].join(",") };
}

export function holdSync(heavy, line) {
  if (!isHeavy(heavy, line) || heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const release = waitLockSync(heavy.home, slotNames(heavy.slots), { info: holderInfo(heavy, line), onWait: tell });
  return { release, env: envWith(HEAVY_LOCK) };
}

export async function hold(heavy, line, { onWait = tell, between } = {}) {
  if (!isHeavy(heavy, line) || heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const release = await waitLock(heavy.home, slotNames(heavy.slots), { info: holderInfo(heavy, line), onWait, between });
  return { release, env: envWith(HEAVY_LOCK) };
}

// Every heavy slot, in order, whatever the command: no heavy command runs beside it.
export async function holdAlone(heavy, line, { onWait = tell, between } = {}) {
  if (heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const held = [];
  const release = () => held.splice(0).reverse().forEach((r) => r());
  try {
    for (const name of slotNames(heavy.slots)) held.push(await waitLock(heavy.home, name, { info: holderInfo(heavy, line), onWait, between }));
  } catch (e) {
    release();
    throw e;
  }
  return { release, env: envWith(HEAVY_LOCK) };
}
