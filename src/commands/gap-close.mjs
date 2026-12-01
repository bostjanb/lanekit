import fs from "node:fs";
import path from "node:path";
import { checkoutOf } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { closedText, findGap, gapsDir, missingForClosed, requireGaps } from "../gaps.mjs";
import { today } from "../items.mjs";
import { requireLane } from "../lanes.mjs";

export const meta = {
  usage: "lk gap close <id> [--note <text>]",
  summary: "Move an open gap to closed/, stamp closed, record what proved it",
  mode: "none",
  options: { note: { type: "string" } },
};

export function run(ctx) {
  const [id, ...extra] = ctx.positionals;
  if (!id || extra.length) throw new UsageError("usage: lk gap close <id> [--note <text>]");
  const config = requireGaps(ctx.project);
  if (!checkoutOf(config)) requireLane(ctx, "lk gap close");
  const gap = findGap(config, id);
  if (gap.status !== "open") throw new Refused(`${id} is already closed`);
  if (Object.hasOwn(gap.fm, "closed") || gap.sections["What proved it"]) throw new Refused(`${id} already has closing data; run lk gap check`);
  const note = ctx.values.note?.trim();
  if (ctx.values.note !== undefined && !note) throw new UsageError("--note is empty");
  const missing = missingForClosed(config, note === undefined ? gap.sections : { ...gap.sections, "What proved it": true });
  if (missing.includes("What proved it")) throw new UsageError('--note is required: gaps.closedRequires names "What proved it"');
  if (missing.length) throw new Refused(`${id} has no ${missing.map((n) => `## ${n}`).join(", ")} section, which gaps.closedRequires needs on a closed gap; add it first`);
  const target = path.join(gapsDir(config), "closed", `${id}.md`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, closedText(fs.readFileSync(gap.file, "utf8"), today(), note), { flag: "wx" });
  fs.rmSync(gap.file);
  const to = path.relative(checkoutOf(config), target).split(path.sep).join("/");
  return { text: `closed ${id}: moved ${gap.rel} to ${to}\nthe move is not committed: it belongs to the change that closes the gap`, json: { id, from: gap.rel, to } };
}
