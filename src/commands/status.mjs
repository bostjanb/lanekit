import { bundleNow } from "../bundle.mjs";
import { laneActor } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { colourWanted, widthOf } from "../term.mjs";
import { dashboardJson, dashboardModel, renderBrief, renderDashboard } from "./overview.mjs";

const USAGE = "lk status [--brief [--lane]]";

export const meta = {
  usage: USAGE,
  summary: "The dashboard of bare lk, and each bundle that runs in a lane of this machine, under Now and in the lane's row; --brief is a few lines for an agent, and with --lane nothing outside a lane",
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
    .map((b) => ({ lane: b.lane, actor: laneActor(machine, { name: b.lane }), activity: b.now.activity, since: b.now.since }));
}

// The dashboard's model with the bundles in it, for the text only. A bundle reads as a run
// of its lane, `run <lane>: bundle gate <n>/<maxGates>: <ids>`, and the lane's row names it
// where a lane names its task: a lane that bundles holds no claim and has merges in its
// tree, so without this it would read "working, unclaimed".
function withBundles(m, running, now = Date.now()) {
  if (!running.length) return m;
  const by = new Map(running.map((b) => [b.actor, b]));
  const row = (a) => {
    const b = by.get(a.actor);
    const since = b ? Date.parse(b.since) : NaN;
    return b && !a.current ? { ...a, checkout: null, current: { id: b.activity, title: null, ageMs: Number.isNaN(since) ? null : Math.max(0, now - since) } } : a;
  };
  return {
    ...m,
    runs: [...m.runs, ...running.map((b) => ({ lane: b.lane, phase: "bundle", id: b.activity.replace(/^bundle /, "") }))],
    lanesAndHosts: { ...m.lanesAndHosts, machines: m.lanesAndHosts.machines.map((x) => ({ ...x, actors: x.actors.map(row) })) },
  };
}

export function run(ctx) {
  if (ctx.positionals.length || (ctx.values.lane && !ctx.values.brief)) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.lane && !ctx.lane) return { text: null, json: null };
  const m = dashboardModel(ctx);
  const text = ctx.values.brief ? renderBrief(m) : renderDashboard(withBundles(m, bundles(ctx)), { width: widthOf(), color: colourWanted() });
  return { text, json: dashboardJson(ctx, m) };
}
