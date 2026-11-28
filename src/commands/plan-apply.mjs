import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { providedByStore } from "../profile.mjs";
import { planDoc, rewriteIds } from "../plandoc.mjs";
import { readDoc } from "./plan-check.mjs";

const USAGE = "lk plan apply <file> [--dry-run] [--drop-dependency <id>]...";

export const meta = {
  usage: USAGE,
  summary: "Create or update the plan and its items from a plan document in one commit",
  mode: "write",
  options: { "dry-run": { type: "boolean" }, "drop-dependency": { type: "string", multiple: true } },
};

const show = (v) => (v === undefined ? "(none)" : Array.isArray(v) ? `[${v.join(", ")}]` : JSON.stringify(v));

function describe(c) {
  if (c.relinked) return `linked ${c.handle} to ${c.relinked} by its recorded handle`;
  if (c.new) return `new ${c.new} ${c.handle ?? c.id}: ${JSON.stringify(c.title)}`;
  return c.field === "body" ? `${c.id} body: changed` : `${c.id} ${c.field}: ${show(c.from)} -> ${show(c.to)}`;
}

export function run(ctx) {
  const [file, ...extra] = ctx.positionals;
  if (!file || extra.length) throw new UsageError(`usage: ${USAGE}`);
  const { text, issues, doc } = readDoc(file);
  const refuse = (list) => {
    throw new UsageError(list.join("\n"));
  };
  if (issues.length) refuse(issues);
  const dry = Boolean(ctx.values["dry-run"]);
  const dropDependencies = ctx.values["drop-dependency"] ?? [];
  const tmp = `${file}.lanekit-tmp`;
  let result;
  if (dry) {
    result = planDoc(ctx.store.load(), doc, { dropDependencies, provided: providedByStore(ctx.store.dir, ctx.project) });
    if (result.issues.length) refuse(result.issues);
  } else {
    try {
      result = ctx.store.write((state) => {
        const r = planDoc(state, doc, { dropDependencies, provided: providedByStore(ctx.store.dir, ctx.project) });
        if (r.issues.length) refuse(r.issues);
        const links = [...r.assigned, ...r.relinked];
        if (links.length) {
          try {
            fs.writeFileSync(tmp, rewriteIds(text, links));
          } catch (e) {
            throw new UsageError(`cannot write ${tmp}, nothing was applied: ${e.message}`);
          }
        }
        return { writes: r.writes, message: r.message, result: r };
      });
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      throw e;
    }
  }
  const links = [...result.assigned, ...result.relinked];
  const lines = result.changes.map(describe);
  for (const k of result.kept) lines.push(`kept: ${k.id} depends on ${k.depends_on}, which is not part of the document; --drop-dependency ${k.depends_on} removes it`);
  for (const r of result.removed) {
    lines.push(`removed from the plan: ${r.id} ${JSON.stringify(r.title)} (${r.state})${["landed", "answered"].includes(r.state) ? "" : `; to drop it run: lk set ${r.id} state=dropped`}`);
  }
  for (const w of result.warnings) lines.push(`warning: ${w}`);
  let exit = 0;
  if (result.changes.length === 0) lines.push("no changes");
  else if (dry) lines.push("dry run: nothing written");
  else {
    const stored = Object.keys(result.writes).length > 0;
    let written = "";
    if (links.length) {
      try {
        fs.renameSync(tmp, file);
        written = `; wrote ${links.length} id(s) into ${file}`;
      } catch (e) {
        exit = 1;
        lines.push(
          `${stored ? "applied in one commit" : "linked"}, but could not update ${file}: ${e.message}`,
          ...links.map((l) => `  ${l.handle} = ${l.id}`),
          `the rewritten document is ${tmp}; move it over ${file}, or apply again: items are recognised by their recorded handle`,
        );
      }
    }
    if (exit === 0) lines.push(stored ? `applied in one commit${written}` : `no store changes${written}`);
  }
  return {
    text: lines.join("\n"),
    json: {
      dryRun: dry,
      changes: result.changes,
      created: result.assigned.map(({ handle, id }) => ({ handle, id })),
      relinked: result.relinked.map(({ handle, id }) => ({ handle, id })),
      kept: result.kept,
      removed: result.removed,
      warnings: result.warnings,
    },
    exit,
  };
}
