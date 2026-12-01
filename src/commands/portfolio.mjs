import { fleetLine, stuckHint } from "../hosts.mjs";
import { bar } from "../progress.mjs";
import { ago, fit, pad, plural, widthOf } from "../term.mjs";
import { portfolioRows } from "../portfolio.mjs";

export const meta = {
  usage: "lk portfolio [--group <g>]",
  summary: "Every registered project on this machine by priority: progress, what waits on you, what is next, and its hosts with what each is doing",
  mode: "none",
  noProject: true,
  options: { group: { type: "string" } },
};

export function run(ctx) {
  const rows = portfolioRows(ctx.machine, ctx.home, { offline: ctx.values.offline, group: ctx.values.group });
  if (!rows.length) return { text: "no workspaces recorded on this machine", json: [] };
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
    const indent = " ".repeat([...head].length);
    lines.push(fit(`${indent}next: ${r.next ?? "nothing eligible"}`, width));
    const hostW = Math.max(0, ...r.hosts.map((h) => [...h.host].length));
    for (const h of r.hosts) lines.push(fit(`${indent}${pad(h.host, hostW)}  ${fleetLine(h, ago)}`, width));
    const hint = stuckHint(r.stuck);
    if (hint) lines.push(fit(`${indent}hint: ${hint}`, width));
  }
  return { text: lines.join("\n"), json: rows };
}
