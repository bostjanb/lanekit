import { UsageError } from "../errors.mjs";
import { asList, isResolved } from "../items.mjs";

export const meta = {
  usage: "lk status [--plan <key>]",
  summary: "Per plan and phase: counts by state and every open item",
  mode: "read",
  options: { plan: { type: "string" } },
};

function groupOf(state, plan, items) {
  const order = plan ? asList(plan.fm.phases) : [];
  const keys = [...order];
  if (items.some((r) => !order.includes(r.fm.phase))) keys.push(null);
  const phases = [];
  for (const key of keys) {
    const inPhase = items.filter((r) => (order.includes(r.fm.phase) ? r.fm.phase : null) === key);
    if (!inPhase.length) continue;
    const counts = {};
    for (const r of inPhase) counts[r.fm.state] = (counts[r.fm.state] ?? 0) + 1;
    phases.push({
      phase: key,
      counts,
      items: inPhase
        .filter((r) => !isResolved(state, r.stem))
        .map((r) => ({
          id: r.stem,
          state: r.fm.state,
          title: r.fm.title,
          waits_on: r.fm.waits_on ?? null,
          unresolved: asList(r.fm.depends_on).filter((d) => !isResolved(state, d)),
        })),
    });
  }
  return {
    plan: plan ? plan.stem : null,
    state: plan ? plan.fm.state : null,
    title: plan ? plan.fm.title : null,
    phases,
  };
}

export function run(ctx) {
  const { state, values } = ctx;
  const plans = state.records.filter((r) => r.fm.kind === "plan").sort((a, b) => a.stem.localeCompare(b.stem));
  if (values.plan !== undefined && !plans.some((p) => p.stem === values.plan)) {
    throw new UsageError(`unknown plan ${values.plan}`);
  }
  const work = state.records.filter((r) => r.fm.kind !== "plan");
  const groups = plans
    .filter((p) => values.plan === undefined || p.stem === values.plan)
    .map((p) => groupOf(state, p, work.filter((r) => r.fm.plan === p.stem)));
  if (values.plan === undefined) {
    const loose = work.filter((r) => !plans.some((p) => p.stem === r.fm.plan));
    if (loose.length) groups.push(groupOf(state, null, loose));
  }
  const lines = [];
  for (const g of groups) {
    lines.push(g.plan ? `plan ${g.plan} [${g.state}] ${g.title}` : "(no plan)");
    for (const p of g.phases) {
      const counts = Object.entries(p.counts)
        .map(([s, n]) => `${s} ${n}`)
        .join(", ");
      lines.push(`  ${p.phase ?? "(no phase)"}: ${counts}`);
      for (const i of p.items) {
        const extra = [
          i.waits_on ? `waits_on=${i.waits_on}` : "",
          i.unresolved.length ? `needs=${i.unresolved.join(",")}` : "",
        ].filter(Boolean);
        lines.push(`    ${i.id} ${i.state} ${i.title}${extra.length ? `  ${extra.join("  ")}` : ""}`);
      }
    }
  }
  return { text: lines.join("\n") || "nothing to show", json: groups };
}
