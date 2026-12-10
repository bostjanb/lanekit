import { bundleNow, shortActivity } from "../bundle.mjs";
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
    .map((l) => ({ lane: l.name, actor: laneActor(machine, l), now: bundleNow(home, project.project, l.name) }))
    .filter((b) => b.now);
}

// What a lane's row says after its activity at the longest: " for 47h, heartbeat 59m ago",
// and of a heartbeat that stopped " 47h, no heartbeat since 2026-01-02 03:04".
const AFTER = 28;
const AFTER_SILENT = 42;

// The dashboard's model with the bundles in it, for the text only. A bundle reads as a run
// of its lane, `run <lane>: bundle gate <n>/<maxGates>: <ids>`, and the lane's row names it
// where a lane names its task: a lane that bundles holds no claim and has merges in its
// tree, so without this it would read "working, unclaimed". The row says the bundle's own
// record, which is newer than the lane's record in the store, with as many ids as leave room
// for the age and the heartbeat in a row `width` wide.
function withBundles(m, running, width, now = Date.now()) {
  if (!running.length) return m;
  const by = new Map(running.map((b) => [b.actor, b.now]));
  const size = (text) => [...text].length;
  // The column of the lanes' names, as the dashboard lays it out.
  const names = Math.min(20, Math.max(...m.lanesAndHosts.machines.flatMap((x) => [size(x.machine), ...x.actors.map((a) => size(a.actor) + 2)])));
  const row = (a) => {
    const b = by.get(a.actor);
    if (!b || a.current) return a;
    const text = shortActivity(b, width - Math.max(size(a.actor) + 2, names) - 2 - (a.activity?.stale ? AFTER_SILENT : AFTER));
    const since = Date.parse(b.since);
    const ageMs = Number.isNaN(since) ? null : Math.max(0, now - since);
    return { ...a, checkout: null, current: { id: text, title: null, ageMs }, activity: a.activity && { ...a.activity, text, ageMs } };
  };
  return {
    ...m,
    runs: [...m.runs, ...running.map((b) => ({ lane: b.lane, phase: "bundle", id: b.now.activity.replace(/^bundle /, "") }))],
    lanesAndHosts: { ...m.lanesAndHosts, machines: m.lanesAndHosts.machines.map((x) => ({ ...x, actors: x.actors.map(row) })) },
  };
}

export function run(ctx) {
  if (ctx.positionals.length || (ctx.values.lane && !ctx.values.brief)) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.lane && !ctx.lane) return { text: null, json: null };
  const m = dashboardModel(ctx);
  const width = widthOf();
  const text = ctx.values.brief ? renderBrief(m) : renderDashboard(withBundles(m, bundles(ctx), width), { width, color: colourWanted() });
  return { text, json: dashboardJson(ctx, m) };
}
