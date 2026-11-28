import { writeControl } from "../control.mjs";
import { setHostPause, viaPortfolio } from "./pause.mjs";

export const meta = {
  usage: "lk resume [--machine <name>]",
  summary: "Resume the worker of a machine (default: this one)",
  mode: "write",
  noProject: viaPortfolio,
  options: { machine: { type: "string" } },
};

export function run(ctx) {
  const name = ctx.values.machine ?? ctx.machine.machine;
  const all = ctx.project === null;
  if (all) setHostPause(ctx, name, null, `resume(${name})`);
  else writeControl(ctx.store, name, { pausedUntil: null, reason: "" }, `resume(${name})`);
  return { text: `${name} resumed${all ? " for all its projects" : ""}`, json: { machine: name, pausedUntil: null, scope: all ? "portfolio" : "project" } };
}
