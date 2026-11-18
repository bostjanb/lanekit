import fs from "node:fs";
import { UsageError } from "../errors.mjs";

export const meta = {
  usage: "lk agent-guide [--format md]",
  summary: "Print the guide for an agent working in a lane",
  mode: "none",
  noProject: true,
  options: { format: { type: "string" } },
};

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

export function guideText() {
  const { version } = JSON.parse(read("../../package.json"));
  return { version, text: `lanekit ${version} agent guide\n\n${read("../../docs/agent-guide.md")}` };
}

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError("usage: lk agent-guide [--format md]");
  if (ctx.values.format !== undefined && ctx.values.format !== "md") throw new UsageError("--format must be md");
  const { version, text } = guideText();
  return { text: text.trimEnd(), json: { version, text } };
}
