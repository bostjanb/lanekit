import { writeControl } from "../control.mjs";

export const meta = {
  usage: "lk resume [--machine <name>]",
  summary: "Resume the runner of a machine (default: this one)",
  mode: "write",
  options: { machine: { type: "string" } },
};

export function run(ctx) {
  const name = ctx.values.machine ?? ctx.machine.machine;
  writeControl(ctx.store, name, { pausedUntil: null, reason: "" }, `resume(${name})`);
  return { text: `${name} resumed`, json: { machine: name, pausedUntil: null } };
}
