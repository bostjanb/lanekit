import { requireKey } from "../lanes.mjs";
import { readActive, writeActive } from "../machine-state.mjs";
import { runCommands } from "../shell.mjs";

export const meta = {
  usage: "lk down",
  summary: "Run services.down and clear the active project",
  mode: "none",
  options: {},
};

export function down(ctx) {
  const commands = requireKey(ctx.project.services.down, "services.down");
  runCommands(commands, ctx.lane ? ctx.lane.path : ctx.project.root, ctx.lane?.name);
  if (readActive(ctx.home) === ctx.project.project) writeActive(ctx.home, null);
}

export function run(ctx) {
  down(ctx);
  return { text: `down ${ctx.project.project}`, json: { activeProject: readActive(ctx.home) } };
}
