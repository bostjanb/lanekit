import { UsageError } from "../errors.mjs";
import { asList } from "../items.mjs";

export const meta = {
  usage: "lk graph [--plan <key>]",
  summary: "Mermaid flowchart of items and dependencies",
  mode: "read",
  options: { plan: { type: "string" } },
};

const node = (id) => id.replace(/[^A-Za-z0-9]/g, "_");
const label = (s) => s.replaceAll('"', "#quot;");
const cls = (s) => `state_${s.replaceAll("-", "_")}`;

export function run(ctx) {
  const { state, values } = ctx;
  let records = state.records;
  if (values.plan !== undefined) {
    if (state.byId.get(values.plan)?.fm.kind !== "plan") throw new UsageError(`unknown plan ${values.plan}`);
    records = records.filter((r) => r.stem === values.plan || r.fm.plan === values.plan);
  }
  const nodes = new Map();
  const edges = [];
  for (const r of records) nodes.set(r.stem, { text: `${r.stem} ${r.fm.title}`, state: r.fm.state });
  for (const r of records) {
    for (const dep of asList(r.fm.depends_on)) {
      if (!nodes.has(dep)) {
        const known = state.byId.get(dep);
        if (known) nodes.set(dep, { text: `${dep} ${known.fm.title}`, state: known.fm.state });
        else nodes.set(dep, { text: dep, state: state.gaps.has(dep) ? `gap_${state.gaps.get(dep)}` : "unknown" });
      }
      edges.push([dep, r.stem]);
    }
  }
  const states = new Set();
  const lines = ["flowchart LR"];
  for (const [id, n] of nodes) {
    states.add(n.state);
    lines.push(`  ${node(id)}["${label(n.text)}"]:::${cls(n.state)}`);
  }
  for (const [from, to] of edges) lines.push(`  ${node(from)} --> ${node(to)}`);
  for (const s of [...states].sort()) lines.push(`  classDef ${cls(s)} stroke-width:2px`);
  const text = lines.join("\n");
  return { text, json: { mermaid: text } };
}
