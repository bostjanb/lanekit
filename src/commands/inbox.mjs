import { UsageError } from "../errors.mjs";
import { dependentIds, dependents } from "../items.mjs";
import { inlineOptions, optionsOf } from "../options.mjs";

const USAGE = "lk inbox [--who <name>] [--format md] [--ids]";

export const meta = {
  usage: USAGE,
  summary: "Open questions and needs-input tasks, most-blocking first; --format md is a digest to send to a person",
  mode: "read",
  options: { who: { type: "string" }, format: { type: "string" }, ids: { type: "boolean" } },
};

const SHOWN_BLOCKED = 3;
const flat = (s) => s.replace(/\s+/g, " ").trim();

function lastQuestion(body) {
  const parts = body.split(/^## Question[ \t]*$/m);
  return parts.length > 1 ? flat(parts.at(-1).split(/^## /m)[0]) : "";
}

export function digestItems(state, records) {
  return records
    .map((r) => {
      const blocked = [...(r.fm.kind === "task" ? [r.stem] : []), ...dependentIds(state, r.stem)];
      const question = r.fm.kind === "task" ? lastQuestion(r.body) || r.fm.title : r.fm.title;
      const titles = blocked.map((id) => ({ id, title: state.byId.get(id)?.fm.title ?? id }));
      return { id: r.stem, question, blocked: titles, options: optionsOf(r.fm), recommended: r.fm.recommended ?? null };
    })
    .sort((a, b) => b.blocked.length - a.blocked.length || a.id.localeCompare(b.id));
}

export function digestText(items, { ids = false } = {}) {
  if (!items.length) return "No open questions.";
  const named = (x) => (ids ? `${x.title} (${x.id})` : x.title);
  const out = [`${items.length} open question${items.length === 1 ? "" : "s"}, most blocking first.`, ""];
  items.forEach((q, i) => {
    out.push(`${i + 1}. ${q.question}${ids ? ` (${q.id})` : ""}`);
    const first = q.blocked.slice(0, SHOWN_BLOCKED).map((x) => named({ ...x, title: flat(x.title) }));
    const more = q.blocked.length - first.length;
    out.push(`   - ${q.blocked.length ? `Blocks ${q.blocked.length}: ${first.join("; ")}${more ? `; and ${more} more` : ""}` : "Blocks nothing yet"}`);
    for (const o of q.options) out.push(`   - ${o.key}) ${o.text}`);
    if (q.recommended !== null) out.push(`   - Recommended: ${q.recommended}`);
    out.push("");
  });
  out.push(items.some((q) => q.options.length) ? 'Reply with the question number and an option, for example "1 A", or answer in your own words.' : "Reply with the question number and your answer.");
  return out.join("\n");
}

export function run(ctx) {
  const { state, values } = ctx;
  if (values.format !== undefined && values.format !== "md") throw new UsageError("--format must be md");
  if (values.ids && values.format !== "md") throw new UsageError("--ids is for --format md");
  const open = state.records
    .filter((r) => (r.fm.kind === "question" && r.fm.state === "open") || (r.fm.kind === "task" && r.fm.state === "needs-input"))
    .filter((r) => values.who === undefined || r.fm.waits_on === values.who);
  if (values.format === "md") {
    const items = digestItems(state, open);
    return { text: digestText(items, { ids: values.ids }), json: items };
  }
  const rows = open
    .map((r) => ({
      id: r.stem,
      kind: r.fm.kind,
      state: r.fm.state,
      waits_on: r.fm.waits_on ?? null,
      dependents: dependents(state, r.stem),
      title: r.fm.title,
      options: optionsOf(r.fm),
      recommended: r.fm.recommended ?? null,
      choices: inlineOptions(r.fm),
    }))
    .sort((a, b) => b.dependents - a.dependents || a.id.localeCompare(b.id));
  const text = rows
    .map((r) => `${r.id}  ${r.kind}  ${r.state}  waits_on=${r.waits_on ?? "-"}  blocks=${r.dependents}  ${r.title}${r.choices ? `  ${r.choices}` : ""}`)
    .join("\n");
  return { text: text || "inbox empty", json: rows.map(({ choices, ...r }) => r) };
}
