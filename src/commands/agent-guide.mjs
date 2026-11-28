import fs from "node:fs";
import { UsageError } from "../errors.mjs";

const USAGE = "lk agent-guide [--format md] [--hook]";

export const meta = {
  usage: USAGE,
  summary: "Print the guide for an agent working in a lane; --hook prints the session hook that shows an agent the status",
  mode: "none",
  noProject: true,
  options: { format: { type: "string" }, hook: { type: "boolean" } },
};

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

export function guideText() {
  const { version } = JSON.parse(read("../../package.json"));
  return { version, text: `lanekit ${version} agent guide\n\n${read("../../docs/agent-guide.md")}` };
}

// A Claude Code SessionStart hook for the user's settings file. What it prints reaches the
// agent as context: the brief status and the lane's claimed task inside a lane, and nothing
// anywhere else, a failing lk included.
export const SESSION_HOOK = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "lk status --brief --lane 2>/dev/null || true" }] }] } };

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.hook) return { text: JSON.stringify(SESSION_HOOK, null, 2), json: SESSION_HOOK };
  if (ctx.values.format !== undefined && ctx.values.format !== "md") throw new UsageError("--format must be md");
  const { version, text } = guideText();
  return { text: text.trimEnd(), json: { version, text } };
}
