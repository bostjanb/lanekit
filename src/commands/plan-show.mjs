import { UsageError } from "../errors.mjs";
import { afterHold } from "../eligibility.mjs";
import { asList, getRecord, isResolved, numberOf } from "../items.mjs";
import { bar, forecast, forecastText, percentText, planProgress } from "../progress.mjs";
import { itemWaves, wavesLines } from "../waves.mjs";

export const meta = {
  usage: "lk plan show <key> [--format md]",
  summary: "A plan with live state: per phase a bar, percent, forecast and each item, then the waves of what is left",
  mode: "read",
  options: { format: { type: "string" } },
};

const BAR = 10;

function itemLine(state, r) {
  const holder = ["claimed", "review"].includes(r.fm.state) ? (r.fm.claimed_by ?? null) : null;
  const waits = [...asList(r.fm.depends_on).filter((d) => !isResolved(state, d)), ...(r.fm.waits_on ? [r.fm.waits_on] : [])];
  return { id: r.stem, kind: r.fm.kind, state: r.fm.state, title: r.fm.title, holder, waitsOn: waits };
}

const plain = (i) => `${i.id} ${i.state}${i.holder ? ` (${i.holder})` : ""}  ${i.title}${i.waitsOn.length ? `  waits on ${i.waitsOn.join(", ")}` : ""}`;

function wavesMd(waves) {
  if (!waves.waves.length && !waves.cycle.length) return ["No task left to run."];
  const groups = (w) => [...w.independent.map((r) => r.id), ...w.chains.map((c) => c.map((r) => r.id).join(" -> "))].join("; ");
  const out = waves.waves.map((w) => `- Wave ${w.wave}${w.gates.length ? ` (gated by ${w.gates.map((r) => r.id).join(", ")})` : ""}: ${groups(w)}`);
  if (waves.cycle.length) out.push(`- Not placed, in a dependency cycle: ${waves.cycle.map((r) => r.id).join(", ")}`);
  return [...out, "", "The tasks of one wave can run in parallel; a -> b share paths and run one after another."];
}

export function run(ctx) {
  const [key, ...extra] = ctx.positionals;
  const { format } = ctx.values;
  if (!key || extra.length) throw new UsageError("usage: lk plan show <key> [--format md]");
  if (format !== undefined && format !== "md") throw new UsageError("--format must be md");
  const { state } = ctx;
  const plan = getRecord(state, key, "plan");
  const progress = planProgress(state);
  const mine = progress.plans.find((p) => p.key === key);
  const items = state.records.filter((r) => r.dir === "items" && r.fm.plan === key).sort((a, b) => numberOf(a.stem) - numberOf(b.stem));
  const order = asList(plan.fm.phases);
  const keys = [...order];
  if (items.some((r) => !order.includes(r.fm.phase))) keys.push(null);
  const phases = keys
    .map((phase) => {
      const inPhase = items.filter((r) => (order.includes(r.fm.phase) ? r.fm.phase : null) === phase);
      const group = mine.phases.find((p) => p.phase === phase);
      return {
        phase,
        percent: group && !group.nothingPlanned ? group.percent : null,
        bar: group ? bar(group.done.weight, group.inFlight.weight, group.total.weight, BAR) : null,
        forecast: group ? forecastText(forecast(group, progress.velocity), { callout: false }) : null,
        items: inPhase.map((r) => itemLine(state, r)),
      };
    })
    .filter((p) => p.items.length);
  const head = { key, title: plan.fm.title, state: plan.fm.state, percent: mine.nothingPlanned ? null : mine.percent, forecast: forecastText(mine.forecast, { callout: false }) };
  const waves = itemWaves(state, items.map((r) => r.stem));
  const after = asList(plan.fm.after).map((ref) => ({ ref, hold: afterHold(state, ref) }));
  const afterText = after.length ? `after ${after.map((a) => a.hold ?? `${a.ref} is over`).join(", ")}` : null;
  const json = { ...head, ...(after.length ? { after } : {}), phases, waves };
  if (format === "md") {
    const out = [`# ${head.title} (${key})`, "", `${head.state}, ${percentText(mine)}. Forecast: ${head.forecast}.`];
    if (afterText) out.push("", `Starts ${afterText}.`);
    for (const p of phases) {
      out.push("", `## ${p.phase ?? "No phase"}`, "");
      if (p.bar) out.push(`\`${p.bar}\` ${p.percent === null ? "nothing planned" : `${p.percent}%`}. Forecast: ${p.forecast}.`, "");
      out.push(...p.items.map((i) => `- ${plain(i)}`));
    }
    out.push("", "## Waves", "", ...wavesMd(waves));
    return { text: out.join("\n"), json };
  }
  const out = [`plan ${key} [${head.state}] ${head.title}  ${bar(mine.done.weight, mine.inFlight.weight, mine.total.weight, BAR)} ${percentText(mine)}  ${head.forecast}`];
  if (afterText) out.push(`  ${afterText}`);
  for (const p of phases) {
    out.push(`  ${p.phase ?? "(no phase)"}${p.bar ? `  ${p.bar} ${p.percent === null ? "nothing planned" : `${p.percent}%`}  ${p.forecast}` : ""}`);
    for (const i of p.items) out.push(`    ${plain(i)}`);
  }
  out.push(...wavesLines(waves, (r) => r.id));
  return { text: out.join("\n"), json };
}
