import { expandHome, laneActor } from "../config.mjs";
import { gitTry } from "../git.mjs";
import { claimedTasks } from "../lanes.mjs";

export const meta = {
  usage: "lk lane list",
  summary: "List the lanes of this project",
  mode: "read",
  options: {},
  lenient: true,
};

export function run(ctx) {
  const rows = ctx.machine.lanes
    .filter((l) => l.project === ctx.project.project)
    .map((l) => {
      const dir = expandHome(l.path);
      const head = gitTry(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir });
      const actor = laneActor(ctx.machine, l);
      const task = claimedTasks(ctx.state, (by) => by === actor)[0];
      return {
        name: l.name,
        kind: l.kind ?? "dev",
        path: dir,
        registered: l.registered ?? "machine",
        branch: head.code === 0 ? head.stdout.trim() : null,
        item: task ? task.stem : null,
      };
    });
  const text = rows.map((r) => `${r.name}  ${r.kind}  ${r.path}  ${r.branch ?? "-"}  ${r.item ?? "-"}`).join("\n");
  return { text: text || "no lanes", json: rows };
}
