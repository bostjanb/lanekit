import { UsageError } from "../errors.mjs";
import { eligibleTasks } from "../eligibility.mjs";
import { asList } from "../items.mjs";

export const meta = {
  usage: "lk next [--lane dev|server] [-n N]",
  summary: "The first N eligible tasks",
  mode: "read",
  options: { lane: { type: "string" }, n: { type: "string", short: "n" } },
};

export function run(ctx) {
  const { lane, n } = ctx.values;
  if (lane !== undefined && !["dev", "server"].includes(lane)) throw new UsageError("--lane must be dev or server");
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
  return { text: text || "no eligible tasks", json: tasks };
}
