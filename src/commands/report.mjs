import fs from "node:fs";
import { liveActivities } from "../activity.mjs";
import { probeLanes } from "../hosts.mjs";
import { UsageError } from "../errors.mjs";
import { gapSummary } from "../gaps.mjs";
import { renderHtml, renderMarkdown, reportModel, sinceDefault } from "../report.mjs";

export const meta = {
  usage: "lk report [--audience team|client] [--format md|html] [--out <file>] [--since <YYYY-MM-DD>] [--plan <key>]",
  summary: "Progress report for colleagues or a client, as Markdown or one HTML file",
  mode: "read",
  options: { audience: { type: "string" }, format: { type: "string" }, out: { type: "string" }, since: { type: "string" }, plan: { type: "string" } },
};

export function run(ctx) {
  const { state, values } = ctx;
  const audience = values.audience ?? "team";
  const format = values.format ?? "md";
  if (!["team", "client"].includes(audience)) throw new UsageError("--audience must be team or client");
  if (!["md", "html"].includes(format)) throw new UsageError("--format must be md or html");
  const since = values.since ?? sinceDefault();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(Date.parse(since))) throw new UsageError("--since must be YYYY-MM-DD");
  if (values.plan !== undefined && state.byId.get(values.plan)?.fm.kind !== "plan") throw new UsageError(`unknown plan ${values.plan}`);
  const model = reportModel(state, { audience, since, planKey: values.plan, gaps: ctx.project.gaps ? gapSummary(ctx.project) : null, activities: liveActivities(ctx.store.dir, ctx.machine, ctx.project.project), checkouts: probeLanes(ctx.machine, ctx.project.project) });
  const render = format === "html" ? renderHtml : renderMarkdown;
  const text = render(model, ctx.project.project);
  if (values.out !== undefined) {
    fs.writeFileSync(values.out, text);
    return { text: `wrote ${values.out}`, json: { out: values.out, format, audience } };
  }
  return { text: text.trimEnd(), json: model };
}
