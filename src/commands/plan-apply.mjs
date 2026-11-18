import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { planDoc, rewriteIds } from "../plandoc.mjs";
import { readDoc } from "./plan-check.mjs";

export const meta = {
  usage: "lk plan apply <file> [--dry-run]",
  summary: "Create or update the plan and its items from a plan document in one commit",
  mode: "write",
  options: { "dry-run": { type: "boolean" } },
};

const show = (v) => (v === undefined ? "(none)" : Array.isArray(v) ? `[${v.join(", ")}]` : JSON.stringify(v));

function describe(c) {
  if (c.new) return `new ${c.new} ${c.handle ?? c.id}: ${JSON.stringify(c.title)}`;
  return c.field === "body" ? `${c.id} body: changed` : `${c.id} ${c.field}: ${show(c.from)} -> ${show(c.to)}`;
}

export function run(ctx) {
  const [file, ...extra] = ctx.positionals;
  if (!file || extra.length) throw new UsageError("usage: lk plan apply <file> [--dry-run]");
  const { text, issues, doc } = readDoc(file);
  const refuse = (list) => {
    throw new UsageError(list.join("\n"));
  };
  if (issues.length) refuse(issues);
  const dry = Boolean(ctx.values["dry-run"]);
  let result;
  if (dry) {
    result = planDoc(ctx.store.load(), doc);
    if (result.issues.length) refuse(result.issues);
  } else {
    result = ctx.store.write((state) => {
      const r = planDoc(state, doc);
      if (r.issues.length) refuse(r.issues);
      return { writes: r.writes, message: r.message, result: r };
    });
    if (result.assigned.length) fs.writeFileSync(file, rewriteIds(text, result.assigned));
  }
  const lines = result.changes.map(describe);
  for (const r of result.removed) {
    lines.push(`removed from the plan: ${r.id} ${JSON.stringify(r.title)} (${r.state})${["landed", "answered"].includes(r.state) ? "" : `; to drop it run: lk set ${r.id} state=dropped`}`);
  }
  for (const w of result.warnings) lines.push(`warning: ${w}`);
  if (result.changes.length === 0) lines.push("no changes");
  else if (dry) lines.push("dry run: nothing written");
  else lines.push(`applied in one commit${result.assigned.length ? `; wrote ${result.assigned.length} id(s) into ${file}` : ""}`);
  return {
    text: lines.join("\n"),
    json: { dryRun: dry, changes: result.changes, created: result.assigned.map(({ handle, id }) => ({ handle, id })), removed: result.removed, warnings: result.warnings },
  };
}
