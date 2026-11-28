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

export function run(ctx) {
  if (ctx.positionals.length || (ctx.values.lane && !ctx.values.brief)) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.lane && !ctx.lane) return { text: null, json: null };
  const m = dashboardModel(ctx);
  return { text: ctx.values.brief ? renderBrief(m) : renderDashboard(m, { width: widthOf(), color: colourWanted() }), json: dashboardJson(ctx, m) };
}
