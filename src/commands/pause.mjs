import { writeControl } from "../control.mjs";
import { UsageError } from "../errors.mjs";

export const meta = {
  usage: "lk pause [--machine <name>] [--until <ISO time>] [--reason <text>]",
  summary: "Pause the runner of a machine (default: this one) until resumed or the given time",
  mode: "write",
  options: { machine: { type: "string" }, until: { type: "string" }, reason: { type: "string" } },
};

export function run(ctx) {
  const name = ctx.values.machine ?? ctx.machine.machine;
  let until = null;
  if (ctx.values.until !== undefined) {
    const t = Date.parse(ctx.values.until);
    if (Number.isNaN(t)) throw new UsageError(`--until ${ctx.values.until} is not a date`);
    until = new Date(t).toISOString();
  }
  const reason = ctx.values.reason?.trim() || "paused";
  writeControl(ctx.store, name, { pausedUntil: until, reason }, `pause(${name}): ${reason}`);
  return {
    text: `${name} paused ${until ? `until ${until}` : "until resumed"}`,
    json: { machine: name, pausedUntil: until, reason },
  };
}
