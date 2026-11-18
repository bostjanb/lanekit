import fs from "node:fs";
import { Refused, UsageError } from "../errors.mjs";
import { findGap, requireGaps, verifiedText } from "../gaps.mjs";
import { today } from "../items.mjs";

export const meta = {
  usage: "lk gap verify <id>",
  summary: "Set verified to today: you confirmed the gap against the code",
  mode: "none",
  options: {},
};

export function run(ctx) {
  const [id, ...extra] = ctx.positionals;
  if (!id || extra.length) throw new UsageError("usage: lk gap verify <id>");
  requireGaps(ctx.project);
  const gap = findGap(ctx.project, id);
  if (gap.status !== "open") throw new Refused(`${id} is closed; only open gaps are verified`);
  const date = today();
  fs.writeFileSync(gap.file, verifiedText(fs.readFileSync(gap.file, "utf8"), date));
  return { text: `verified ${id}: ${date}\nthe gap file is not committed: it belongs to the change you are making`, json: { id, verified: date, path: gap.rel } };
}
