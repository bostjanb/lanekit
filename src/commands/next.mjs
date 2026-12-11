import { Refused, UsageError } from "../errors.mjs";
import { eligibleTasks, heldTasks, takeableTasks } from "../eligibility.mjs";
import { asList, splitList } from "../items.mjs";
import { agentOf, resolveModel } from "../tiers.mjs";
import { claimTask } from "./claim.mjs";

export const meta = {
  usage: "lk next [--lane dev|server] [-n N]\n  lk next --take --max-tier <t> [--as <actor>] [--lane dev|server] [--skip <ids>] [--allow-held]",
  summary: "The first N eligible tasks, then the first five held ones with what holds them; or claim the first eligible one with --take",
  mode: "read",
  options: { lane: { type: "string" }, n: { type: "string", short: "n" }, take: { type: "boolean" }, as: { type: "string" }, "max-tier": { type: "string" }, skip: { type: "string" }, "allow-held": { type: "boolean" } },
};

class NothingToTake extends Error {}

function take(ctx, lane) {
  const { values } = ctx;
  const maxTier = values["max-tier"];
  if (maxTier === undefined) throw new UsageError("--take needs --max-tier <tier>");
  const { tiers } = agentOf(ctx.state.config);
  if (!tiers.includes(maxTier)) throw new UsageError(`--max-tier ${maxTier} is not one of ${tiers.join(", ")}`);
  if (values.n !== undefined) throw new UsageError("--take takes one task; -n does not apply");
  if (values.offline) throw new UsageError("--take writes; it refuses --offline");
  const actor = values.as ?? ctx.actor;
  const skip = new Set(splitList(values.skip) ?? []);
  let taken = null;
  const pick = (state) => {
    const held = state.records.find((r) => r.fm.kind === "task" && r.fm.state === "claimed" && r.fm.claimed_by === actor);
    if (held && !values["allow-held"]) throw new Refused(`${actor} still holds ${held.stem}; finish, park or release it first, or pass --allow-held`);
    const rec = takeableTasks(state, lane, maxTier, ctx.machine.profile).find((r) => !skip.has(r.stem));
    if (!rec) throw new NothingToTake();
    taken = { id: rec.stem, plan: rec.fm.plan ?? null, model: resolveModel(state.config, rec).model, tier: rec.fm.tier ?? null, stamp: rec.fm.stamp ?? null, claimed_by: actor };
    return rec.stem;
  };
  try {
    claimTask(ctx.store, pick, actor, lane, false, maxTier, ctx.machine?.profile ?? null);
  } catch (e) {
    if (!(e instanceof NothingToTake)) throw e;
    return { text: `nothing to take for tier ${maxTier}`, json: null, exit: 3 };
  }
  return { text: `${taken.id}:${taken.plan ?? "-"}:${taken.model}`, json: taken };
}

export function run(ctx) {
  const { lane, n } = ctx.values;
  if (lane !== undefined && !["dev", "server"].includes(lane)) throw new UsageError("--lane must be dev or server");
  if (ctx.values.take) return take(ctx, lane);
  if (["as", "max-tier", "skip", "allow-held"].some((k) => ctx.values[k] !== undefined)) throw new UsageError("--as, --max-tier, --skip and --allow-held need --take");
  const count = n === undefined ? 5 : Number(n);
  if (!Number.isInteger(count) || count < 1) throw new UsageError("-n must be a positive integer");
  const tasks = eligibleTasks(ctx.state, lane)
    .slice(0, count)
    .map((r) => ({
      id: r.stem,
      title: r.fm.title,
      priority: Number(r.fm.priority ?? 50),
      lane: r.fm.lane ?? "any",
      stamp: r.fm.stamp ?? null,
      role: r.fm.role ?? null,
      tier: r.fm.tier ?? null,
      effort: r.fm.effort ?? null,
      paths: asList(r.fm.paths),
    }));
  const text = tasks
    .map((t) => `${t.id}  p${t.priority}  stamp=${t.stamp ?? "-"}  ${t.tier ? `tier=${t.tier}  ` : ""}paths=${t.paths.join(",") || "-"}  ${t.title}`)
    .join("\n");
  return { text: `${text || "no eligible tasks"}${heldText(ctx.state, lane)}`, json: tasks };
}

// Below the list, why the first open tasks that are not on it are held (SPEC 5): by
// priority, each with the reasons eligibility gives. A task of the other lane kind, or of a
// plan that is not worked now, is not one this lane waits for and is left out.
const HELD = 5;

function heldText(state, lane) {
  const held = heldTasks(state, lane);
  if (!held.length) return "";
  const lines = held.slice(0, HELD).map(({ rec, reasons }) => `${rec.stem}  p${Number(rec.fm.priority ?? 50)}  ${reasons.join("; ")}  ${rec.fm.title}`);
  return `\n\nheld: ${held.length}${held.length > HELD ? `, the first ${HELD}` : ""}\n${lines.join("\n")}`;
}
