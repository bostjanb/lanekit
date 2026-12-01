import { registerSource } from "../config.mjs";
import { checkRegister, requireGaps, requireSource } from "../gaps.mjs";

export const meta = {
  usage: "lk gap check",
  summary: "Validate every gap file of the project register",
  mode: "none",
  options: {},
};

const where = (i) => `${i.file}:${i.line}`;

export function run(ctx) {
  requireGaps(ctx.project);
  const { open, closed, issues } = checkRegister(ctx.project, new Date(), requireSource(ctx.project, registerSource(ctx.project), "lk gap check"));
  const errors = issues.filter((i) => i.level === "error");
  const warnings = issues.filter((i) => i.level === "warning");
  const lines = [...errors.map((i) => `${where(i)}: ${i.msg}`), ...warnings.map((i) => `warning: ${where(i)}: ${i.msg}`)];
  const counts = `${open} open and ${closed} closed gaps`;
  lines.push(errors.length ? `checked ${counts}: ${errors.length} error(s), ${warnings.length} warning(s)` : `ok: ${counts}, ${warnings.length} warning(s)`);
  return {
    text: lines.join("\n"),
    json: { ok: errors.length === 0, open, closed, errors, warnings },
    exit: errors.length ? 1 : 0,
  };
}
