import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { lastLogLine } from "../items.mjs";
import { parse } from "../frontmatter.mjs";
import { optionsOf } from "../options.mjs";
import { readStored } from "../result.mjs";

function usageOf(fm) {
  if (fm.agent_runs === undefined) return null;
  return { runs: Number(fm.agent_runs), turns: Number(fm.agent_turns ?? 0), cost: fm.agent_cost === undefined ? null : Number(fm.agent_cost), costUnit: fm.agent_cost_unit ?? null, tier: fm.agent_tier ?? null };
}

export function choicesText(fm) {
  const options = optionsOf(fm);
  if (!options.length) return "";
  const lines = options.map((o) => `  ${o.key}) ${o.text}${o.key === fm.recommended ? "  (recommended)" : ""}`);
  if (fm.answer_option !== undefined) lines.push(`answered: ${fm.answer_option}`);
  return `\n\nOptions:\n${lines.join("\n")}`;
}

export const meta = {
  usage: "lk show <id>",
  summary: "Print an item file",
  mode: "read",
  lenient: true,
  options: {},
};

export function run(ctx) {
  const [id] = ctx.positionals;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new UsageError("usage: lk show <id>");
  const file = ["items", "plans"].map((d) => path.join(ctx.store.dir, d, `${id}.md`)).find((f) => fs.existsSync(f));
  if (!file) throw new UsageError(`unknown id ${id}`);
  const text = fs.readFileSync(file, "utf8");
  let json = { id, text };
  let choices = "";
  let lastLog = null;
  try {
    const { fm, body } = parse(text, file);
    lastLog = lastLogLine(body);
    json = { id, lastLog, frontmatter: fm, body, result: readStored(body), usage: usageOf(fm), options: optionsOf(fm), recommended: fm.recommended ?? null, answerOption: fm.answer_option ?? null };
    choices = choicesText(fm);
  } catch {}
  return { text: `${text.replace(/\n$/, "")}${choices}${lastLog === null ? "" : `\n\nLast log: ${lastLog}`}`, json };
}
