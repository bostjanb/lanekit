import { UsageError } from "../errors.mjs";
import { findGap, requireGaps } from "../gaps.mjs";

export const meta = {
  usage: "lk gap show <id>",
  summary: "Print a gap file, open or closed",
  mode: "none",
  options: {},
};

export function run(ctx) {
  const [id, ...extra] = ctx.positionals;
  if (!id || extra.length) throw new UsageError("usage: lk gap show <id>");
  requireGaps(ctx.project);
  const gap = findGap(ctx.project, id, { read: true });
  return {
    text: gap.text.trimEnd(),
    json: { id: gap.id, status: gap.status, path: gap.rel, fm: gap.fm, sections: Object.fromEntries(Object.entries(gap.sections).map(([name, s]) => [name, s.text])) },
  };
}
