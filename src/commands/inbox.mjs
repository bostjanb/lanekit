import { asList, dependents } from "../items.mjs";

export const meta = {
  usage: "lk inbox [--who <name>]",
  summary: "Open questions and needs-input tasks, most-blocking first",
  mode: "read",
  options: { who: { type: "string" } },
};

export function run(ctx) {
  const { state, values } = ctx;
  const rows = state.records
    .filter(
      (r) =>
        (r.fm.kind === "question" && r.fm.state === "open") ||
        (r.fm.kind === "task" && r.fm.state === "needs-input"),
    )
    .filter((r) => values.who === undefined || r.fm.waits_on === values.who)
    .map((r) => ({
      id: r.stem,
      kind: r.fm.kind,
      state: r.fm.state,
      waits_on: r.fm.waits_on ?? null,
      dependents: dependents(state, r.stem),
      title: r.fm.title,
    }))
    .sort((a, b) => b.dependents - a.dependents || a.id.localeCompare(b.id));
  const text = rows
    .map((r) => `${r.id}  ${r.kind}  ${r.state}  waits_on=${r.waits_on ?? "-"}  blocks=${r.dependents}  ${r.title}`)
    .join("\n");
  return { text: text || "inbox empty", json: rows };
}
