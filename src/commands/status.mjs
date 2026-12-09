import { bundleNow } from "../bundle.mjs";
import { UsageError } from "../errors.mjs";
import { colourWanted, widthOf } from "../term.mjs";
import { dashboardJson, dashboardModel, renderBrief, renderDashboard } from "./overview.mjs";

const USAGE = "lk status [--brief [--lane]]";

export const meta = {
  usage: USAGE,
  summary: "The dashboard of bare lk; --brief is a few lines for an agent, and with --lane nothing outside a lane",
  mode: "read",
  options: { brief: { type: "boolean" }, lane: { type: "boolean" } },
};

// The bundles that run in this machine's lanes of the project now (SPEC 7.3).
function bundles(ctx) {
  const { machine, project, home } = ctx;
  return machine.lanes
    .filter((l) => l.project === project.project)
    .map((l) => ({ lane: l.name, now: bundleNow(home, project.project, l.name) }))
    .filter((b) => b.now)
    .map((b) => ({ lane: b.lane, activity: b.now.activity, ids: b.now.ids ?? [], since: b.now.since ?? null }));
}

export function run(ctx) {
  if (ctx.positionals.length || (ctx.values.lane && !ctx.values.brief)) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.lane && !ctx.lane) return { text: null, json: null };
  const m = dashboardModel(ctx);
  const running = bundles(ctx);
  // A bundle reads as a run of its lane: `run <lane>: bundle gate <n>/<maxGates>: <ids>`.
  const shown = { ...m, runs: [...m.runs, ...running.map((b) => ({ lane: b.lane, phase: "bundle", id: b.activity.replace(/^bundle /, "") }))] };
  return { text: ctx.values.brief ? renderBrief(m) : renderDashboard(shown, { width: widthOf(), color: colourWanted() }), json: { ...dashboardJson(ctx, m), bundles: running } };
}
