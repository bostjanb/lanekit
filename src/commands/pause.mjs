import { writeControl } from "../control.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { openPortfolio } from "../portfolio.mjs";

// With a portfolio in the machine file a pause is the host's, for all its projects, and
// needs no project; --project <dir> keeps it to one project, through its store.
export const viaPortfolio = (machine, values) => machine.portfolio !== null && values.project === undefined;

export const meta = {
  usage: "lk pause [--machine <name>] [--until <ISO time>] [--reason <text>]",
  summary: "Pause the worker of a machine (default: this one) until resumed or the given time: for all its projects through the portfolio, without one in this project",
  mode: "write",
  noProject: viaPortfolio,
  options: { machine: { type: "string" }, until: { type: "string" }, reason: { type: "string" } },
};

export function setHostPause(ctx, name, paused, message) {
  openPortfolio(ctx.machine.portfolio, ctx.home).write((json) => {
    const host = json.hosts?.[name];
    if (!host) throw new Refused(`the portfolio names no host ${name}`);
    if (paused) host.paused = paused;
    else delete host.paused;
  }, message);
}

export function pauseOptions(values) {
  let until = null;
  if (values.until !== undefined) {
    const t = Date.parse(values.until);
    if (Number.isNaN(t)) throw new UsageError(`--until ${values.until} is not a date`);
    until = new Date(t).toISOString();
  }
  return { until, reason: values.reason?.trim() || "paused" };
}

export function run(ctx) {
  const name = ctx.values.machine ?? ctx.machine.machine;
  const { until, reason } = pauseOptions(ctx.values);
  const all = ctx.project === null;
  if (all) setHostPause(ctx, name, { until, reason }, `pause(${name}): ${reason}`);
  else writeControl(ctx.store, name, { pausedUntil: until, reason }, `pause(${name}): ${reason}`);
  return {
    text: `${name} paused ${until ? `until ${until}` : "until resumed"}${all ? " for all its projects" : ""}`,
    json: { machine: name, pausedUntil: until, reason, scope: all ? "portfolio" : "project" },
  };
}
