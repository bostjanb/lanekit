import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { buildEntries, countersText, recordText, splitList } from "../items.mjs";

export const meta = {
  usage: "lk new <task|question|plan> --title <text> [--id <slug>] [--plan <key>] [--phase <p>] [--phases a,b] [--depends a,b] [--waits-on <who>] [--lane dev|server|any] [--stamp <s>] [--role <word>] [--tier <t>] [--effort <e>] [--paths a,b] [--needs a,b] [--closes a,b] [--exit <s>] [--priority <n>] [--estimate <points>] [--summary <text>] [--internal] [--body <text>]\n  lk new --batch <file.json>",
  summary: "Create an item, or many with --batch",
  mode: "write",
  options: {
    title: { type: "string" },
    id: { type: "string" },
    plan: { type: "string" },
    phase: { type: "string" },
    phases: { type: "string" },
    depends: { type: "string" },
    "waits-on": { type: "string" },
    lane: { type: "string" },
    stamp: { type: "string" },
    role: { type: "string" },
    tier: { type: "string" },
    effort: { type: "string" },
    paths: { type: "string" },
    needs: { type: "string" },
    closes: { type: "string" },
    exit: { type: "string" },
    priority: { type: "string" },
    estimate: { type: "string" },
    summary: { type: "string" },
    internal: { type: "boolean" },
    body: { type: "string" },
    batch: { type: "string" },
  },
};

function entriesFrom(ctx) {
  const v = ctx.values;
  if (v.batch !== undefined) {
    if (ctx.positionals.length) throw new UsageError("--batch takes no kind");
    let entries;
    try {
      entries = JSON.parse(fs.readFileSync(v.batch, "utf8"));
    } catch (e) {
      throw new UsageError(`${v.batch}: ${e.message}`);
    }
    if (!Array.isArray(entries) || entries.length === 0) throw new UsageError(`${v.batch}: expected a non-empty array`);
    if (entries.some((e) => e === null || typeof e !== "object" || Array.isArray(e))) {
      throw new UsageError(`${v.batch}: every entry must be an object`);
    }
    return entries.map((e) => ({
      ...e,
      depends_on: typeof e.depends_on === "string" ? splitList(e.depends_on) : e.depends_on,
      paths: typeof e.paths === "string" ? splitList(e.paths) : e.paths,
      needs: typeof e.needs === "string" ? splitList(e.needs) : e.needs,
      closes: typeof e.closes === "string" ? splitList(e.closes) : e.closes,
      phases: typeof e.phases === "string" ? splitList(e.phases) : e.phases,
    }));
  }
  const [kind, ...extra] = ctx.positionals;
  if (!kind || extra.length) throw new UsageError("usage: lk new <task|question|plan> --title ...");
  return [
    {
      kind,
      title: v.title,
      id: v.id,
      plan: v.plan,
      phase: v.phase,
      phases: splitList(v.phases),
      depends_on: splitList(v.depends),
      waits_on: v["waits-on"],
      lane: v.lane,
      stamp: v.stamp,
      role: v.role,
      tier: v.tier,
      effort: v.effort,
      paths: splitList(v.paths),
      needs: splitList(v.needs),
      closes: splitList(v.closes),
      exit: v.exit,
      priority: v.priority,
      estimate: v.estimate,
      summary: v.summary,
      internal: v.internal ? true : undefined,
      body: v.body,
    },
  ];
}

export function run(ctx) {
  const entries = entriesFrom(ctx);
  const result = ctx.store.write((state) => {
    const built = buildEntries(state, entries);
    const writes = { "counters.json": countersText(built.counters) };
    for (const r of built.records) writes[r.file] = recordText(r);
    const first = built.records[0];
    return {
      writes,
      message: `new(${first.stem}): ${entries.length > 1 ? `batch of ${entries.length}` : first.fm.title}`,
      result: { ids: built.records.map((r) => r.stem), refs: built.refs },
    };
  });
  if (ctx.values.batch === undefined) return { text: result.ids[0], json: { id: result.ids[0] } };
  const text = Object.entries(result.refs).map(([ref, id]) => `${ref} -> ${id}`).join("\n");
  return { text: text || result.ids.join("\n"), json: { ids: result.ids, refs: result.refs } };
}
