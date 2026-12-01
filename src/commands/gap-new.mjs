import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkoutOf } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { PLACEHOLDER, checkGapText, gapsDir, newGapText, requireGaps } from "../gaps.mjs";
import { countersText, highest, splitList, today } from "../items.mjs";
import { requireLane } from "../lanes.mjs";

export const meta = {
  usage: "lk gap new --sev <s> --surface a,b --title <text> [--safe <text>] [--closed-by <text>]",
  summary: "Allocate a gap id in the store and write the gap file in the working tree",
  mode: "write",
  options: { sev: { type: "string" }, surface: { type: "string" }, title: { type: "string" }, safe: { type: "string" }, "closed-by": { type: "string" } },
};

function widthOf(state, prefix) {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`);
  let top = null;
  for (const id of state.gaps.keys()) {
    const digits = re.exec(id)?.[1];
    if (digits !== undefined && (top === null || Number(digits) > Number(top))) top = digits;
  }
  return top === null ? 4 : top.length;
}

export function run(ctx) {
  const config = requireGaps(ctx.project);
  const { prefix, severities } = config.gaps;
  const { sev, surface, title, safe, "closed-by": closedBy } = ctx.values;
  if (ctx.positionals.length) throw new UsageError("usage: lk gap new --sev <s> --surface a,b --title <text>");
  if (!severities.includes(sev)) throw new UsageError(`--sev must be one of ${severities.join(", ")}`);
  const tokens = splitList(surface) ?? [];
  if (tokens.length === 0) throw new UsageError("--surface needs at least one path");
  if (typeof title !== "string" || title.trim() === "" || title.includes("\n")) throw new UsageError("--title is the gap in one line");
  if (!checkoutOf(config)) requireLane(ctx, "lk gap new");
  const made = ctx.store.write((state) => {
    const number = Math.max(Number(state.counters[prefix] ?? 0), highest(state, prefix)) + 1;
    const id = `${prefix}-${String(number).padStart(Math.max(widthOf(state, prefix), config.gaps.idMinDigits ?? 0), "0")}`;
    const text = newGapText(
      { id, sev, surface: tokens, verified: today() },
      [["Gap", title.trim()], ["Safe to do anyway", safe ?? `${PLACEHOLDER} say what can proceed regardless.`], ["Closed by", closedBy ?? `${PLACEHOLDER} say what closes it.`]],
    );
    const file = path.join(gapsDir(config), `${id}.md`);
    const rel = path.relative(checkoutOf(config), file).split(path.sep).join("/");
    const issues = checkGapText(config, text, rel, id);
    if (issues.some((i) => i.level === "error")) throw new UsageError(issues.filter((i) => i.level === "error").map((i) => `${i.msg}`).join("\n"));
    return { writes: { "counters.json": countersText({ ...state.counters, [prefix]: number }) }, message: `gap(${id}): reserve id ${randomUUID().slice(0, 8)}`, result: { id, file, rel, text, issues } };
  });
  fs.mkdirSync(path.dirname(made.file), { recursive: true });
  fs.writeFileSync(made.file, made.text, { flag: "wx" });
  const warnings = made.issues.filter((i) => i.level === "warning").map((i) => `warning: ${i.msg}`);
  const text = [made.rel, ...warnings, `${made.id} created; lk does not commit it: add it to the change it belongs to`].join("\n");
  return { text, json: { id: made.id, path: made.rel, warnings } };
}
