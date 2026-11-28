import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { providedByStore } from "../profile.mjs";
import { parseDoc, planDoc } from "../plandoc.mjs";
import { itemWaves, wavesLines } from "../waves.mjs";

export const meta = {
  usage: "lk plan check <file>",
  summary: "Validate a plan document against the store without writing, then print the waves its tasks can run in",
  mode: "read",
  options: {},
};

export function readDoc(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`${file}: ${e.message}`);
  }
  return { text, ...parseDoc(text, file) };
}

export function run(ctx) {
  const [file, ...extra] = ctx.positionals;
  if (!file || extra.length) throw new UsageError("usage: lk plan check <file>");
  const { issues, doc } = readDoc(file);
  const plan = doc && issues.length === 0 ? planDoc(ctx.state, doc, { provided: providedByStore(ctx.store.dir, ctx.project) }) : { issues: [], warnings: [], changes: [] };
  const errors = [...issues, ...plan.issues];
  const lines = [...errors, ...plan.warnings.map((w) => `warning: ${w}`)];
  lines.push(errors.length ? `${errors.length} error(s), ${plan.warnings.length} warning(s)` : `ok: ${doc.entries.length} entries, ${plan.warnings.length} warning(s)`);
  const waves = errors.length ? null : itemWaves(plan.after, plan.ids, { fresh: plan.fresh, handles: plan.handles });
  if (waves) lines.push(...wavesLines(waves, (r) => r.handle ?? r.id));
  return { text: lines.join("\n"), json: { ok: errors.length === 0, errors, warnings: plan.warnings, waves }, exit: errors.length ? 1 : 0 };
}
