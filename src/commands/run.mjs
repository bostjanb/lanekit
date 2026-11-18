import { expandHome, laneActor } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { Stopped, installSignals, live, sleep } from "../exec.mjs";
import { requireKey } from "../lanes.mjs";
import { tick } from "../runner.mjs";

export const meta = {
  usage: "lk run [--once] [--lane <name>]",
  summary: "Unattended runner for one server lane: take, implement, review, gate, publish for review",
  mode: "none",
  options: { once: { type: "boolean" }, lane: { type: "string" } },
};

function pickLane(ctx) {
  const name = ctx.values.lane;
  const found = name
    ? ctx.machine.lanes.find((l) => l.project === ctx.project.project && l.name === name)
    : ctx.lane;
  if (!found) throw new UsageError(name ? `no lane ${name} for ${ctx.project.project}` : "lk run needs --lane or to run inside a lane");
  if ((found.kind ?? "dev") !== "server") throw new UsageError(`lane ${found.name} is not a server lane`);
  return { ...found, path: expandHome(found.path) };
}

function line(r) {
  const parts = [`tick: ${r.status}`];
  if (r.id) parts.push(r.id);
  if (r.note) parts.push(`(${r.note})`);
  return parts.join(" ");
}

function delay(machine, r) {
  const { idleSleepSec, limitSleepSec } = machine.runner;
  if (r.status === "paused") {
    const left = r.until ? (Date.parse(r.until) - Date.now()) / 1000 : limitSleepSec;
    return Math.max(1, Math.min(limitSleepSec, left));
  }
  return ["idle", "offline", "resources", "locked", "error", "yielded"].includes(r.status) ? idleSleepSec : 0;
}

export async function run(ctx) {
  requireKey(ctx.project.run, "run");
  requireKey(ctx.project.landBranch, "landBranch");
  const lane = pickLane(ctx);
  const rctx = { ...ctx, lane, actor: laneActor(ctx.machine, lane) };
  const off = installSignals();
  try {
    if (ctx.values.once) {
      try {
        const r = await tick(rctx);
        return { text: line(r), json: r };
      } catch (e) {
        if (e instanceof Stopped) return { text: "stopped; the journal is kept", json: { status: "stopped-by-signal" } };
        throw e;
      }
    }
    while (!live.stopping) {
      let r;
      try {
        r = await tick(rctx);
      } catch (e) {
        if (e instanceof Stopped) break;
        r = { status: "error", note: e.message.split("\n")[0] };
      }
      if (r.status !== "idle") console.log(line(r));
      await sleep(delay(ctx.machine, r));
    }
    return { text: "stopped; the journal is kept", json: { status: "stopped-by-signal" } };
  } finally {
    off();
  }
}
