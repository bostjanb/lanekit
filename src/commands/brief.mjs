import { briefModel, DEFAULT_BUDGET } from "../brief.mjs";
import { UsageError } from "../errors.mjs";
import { useTaskLane } from "../lanes.mjs";

const USAGE = "lk brief <id> [--budget <chars>] [--format md|json]";

export const meta = {
  usage: USAGE,
  summary: "One document with everything needed to do one task, or to review it",
  mode: "read",
  options: { budget: { type: "string" }, format: { type: "string" } },
};

export function run(ctx) {
  const [id, ...extra] = ctx.positionals;
  if (!id || extra.length) throw new UsageError(`usage: ${USAGE}`);
  const format = ctx.values.format ?? "md";
  if (!["md", "json"].includes(format)) throw new UsageError("--format must be md or json");
  const budget = ctx.values.budget === undefined ? DEFAULT_BUDGET : Number(ctx.values.budget);
  if (!Number.isInteger(budget) || budget < 1) throw new UsageError("--budget must be a positive integer");
  useTaskLane(ctx, id);
  const model = briefModel(ctx, id, { budget });
  return { text: format === "json" ? JSON.stringify(model, null, 2) : model.text.trimEnd(), json: model };
}
