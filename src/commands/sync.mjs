import { Refused } from "../errors.mjs";
import { syncWorkspace } from "../workspace.mjs";

export const meta = {
  usage: "lk sync",
  summary: "Sync the store checkout with its remote; rewrite the workspace guide when it changed",
  mode: "sync",
  options: {},
};

export function run(ctx) {
  let written = [];
  let warning = null;
  if (ctx.project.workspace) {
    try {
      written = syncWorkspace(ctx.project, ctx.store.dir) ?? [];
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      warning = e.message;
    }
  }
  const lines = ["synced", ...(written.length ? [`wrote ${written.join(", ")} in ${ctx.project.workspace}`] : []), ...(warning ? [`warning: ${warning}`] : [])];
  return { text: lines.join("\n"), json: { ok: true, written, warning } };
}
