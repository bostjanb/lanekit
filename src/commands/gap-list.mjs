import { UsageError } from "../errors.mjs";
import { registerSource } from "../config.mjs";
import { gapMatches, queryPath, readRegister, requireGaps, requireSource, sortGaps } from "../gaps.mjs";
import { colourWanted, fit, styler, widthOf } from "../term.mjs";

export const meta = {
  usage: "lk gap list [<path>...] [--sev <s>] [--all]",
  summary: "Open gaps whose surface overlaps the paths, most severe first",
  mode: "none",
  options: { sev: { type: "string" }, all: { type: "boolean" } },
};

export function run(ctx) {
  const config = requireGaps(ctx.project);
  const { sev, all } = ctx.values;
  if (sev !== undefined && !config.gaps.severities.includes(sev)) throw new UsageError(`--sev must be one of ${config.gaps.severities.join(", ")}`);
  const source = requireSource(config, registerSource(config, { fetched: true }), "lk gap list");
  const queries = ctx.positionals.map((p) => queryPath(config, process.cwd(), p)).filter((q) => q !== "");
  const { gaps } = readRegister(config, { closed: Boolean(all), source });
  const rows = sortGaps(config, gaps.filter((g) => !g.unreadable && (sev === undefined || g.sev === sev) && gapMatches(g, queries)));
  const s = styler(colourWanted());
  const width = widthOf();
  const lines = [];
  for (const g of rows) {
    lines.push(fit(`${g.id}  ${g.status === "closed" ? `closed ${g.fm.closed ?? ""}`.trim() : g.sev}  ${g.sentence}`, width));
    if (g.status === "open") lines.push(s.dim(fit(`  safe: ${g.safe}`, width)));
  }
  return {
    text: lines.join("\n") || "no gaps",
    json: rows.map((g) => ({ id: g.id, status: g.status, sev: g.sev, surface: g.surface, verified: g.verified, gap: g.sentence, safe: g.safe, path: g.rel })),
  };
}
