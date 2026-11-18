import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { parseDoc, planDoc } from "../plandoc.mjs";

export const meta = {
  usage: "lk plan check <file>",
  summary: "Validate a plan document against the store without writing",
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
  const plan = doc && issues.length === 0 ? planDoc(ctx.state, doc) : { issues: [], warnings: [], changes: [] };
  const errors = [...issues, ...plan.issues];
  const lines = [...errors, ...plan.warnings.map((w) => `warning: ${w}`)];
  lines.push(errors.length ? `${errors.length} error(s), ${plan.warnings.length} warning(s)` : `ok: ${doc.entries.length} entries, ${plan.warnings.length} warning(s)`);
  return { text: lines.join("\n"), json: { ok: errors.length === 0, errors, warnings: plan.warnings }, exit: errors.length ? 1 : 0 };
}
