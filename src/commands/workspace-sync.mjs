import { UsageError } from "../errors.mjs";
import { GUIDE, syncWorkspace } from "../workspace.mjs";

export const meta = {
  usage: "lk workspace sync [--force]",
  summary: "Write the workspace AGENTS.md from the store's guide, and a CLAUDE.md that imports it",
  mode: "read",
  options: { force: { type: "boolean" } },
};

export function run(ctx) {
  const written = syncWorkspace(ctx.project, ctx.store.dir, { force: ctx.values.force === true });
  if (written === null) throw new UsageError(`the store has no ${GUIDE}: write the workspace guide there first`);
  return {
    text: written.length ? `wrote ${written.join(", ")} in ${ctx.project.workspace}` : "unchanged",
    json: { workspace: ctx.project.workspace, written },
  };
}
