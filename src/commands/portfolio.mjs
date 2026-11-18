import { bar } from "../progress.mjs";
import { fit, pad, plural, widthOf } from "../term.mjs";
import { portfolioRows } from "../portfolio.mjs";

export const meta = {
  usage: "lk portfolio [--group <g>]",
  summary: "Every registered project on this machine by priority: progress, what waits on you, what is next",
  mode: "none",
  noProject: true,
  options: { group: { type: "string" } },
};

export function run(ctx) {
  const rows = portfolioRows(ctx.machine, ctx.home, { offline: ctx.values.offline, group: ctx.values.group });
  if (!rows.length) return { text: "no projects registered in machine.json", json: [] };
  const nameW = Math.min(20, Math.max(...rows.map((r) => [...r.name].length)));
  const groupW = Math.max(0, ...rows.map((r) => [...(r.group ?? "")].length));
  const width = widthOf();
  const lines = [];
  for (const r of rows) {
    const head = `${pad(fit(r.name, nameW), nameW)}  ${groupW ? `${pad(r.group ?? "", groupW)}  ` : ""}`;
    if (r.error) {
      lines.push(fit(`${head}cannot read: ${r.error}`, width));
      continue;
    }
    const parts = [
      bar(r.done.weight, r.inFlight.weight, r.total.weight, 20),
      r.nothingPlanned ? "nothing planned" : `${String(r.percent).padStart(3)}%`,
      `${r.inFlight.count} in flight`,
      `${plural(r.waitingOnUser, "item")} waiting on you`,
      ...(r.blockingGaps === null ? [] : [plural(r.blockingGaps, "blocking gap")]),
    ];
    lines.push(fit(`${head}${parts.join("  ")}`, width));
    lines.push(fit(`${" ".repeat([...head].length)}next: ${r.next ?? "nothing eligible"}`, width));
  }
  return { text: lines.join("\n"), json: rows };
}
