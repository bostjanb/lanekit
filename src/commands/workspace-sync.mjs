import fs from "node:fs";
import path from "node:path";
import { loadProject, machineFile, migrateLanes, oldWorkspaceFile, readObject, workspaceFile } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { GUIDE, syncWorkspace } from "../workspace.mjs";
import { removeOld } from "./config-migrate.mjs";

export const meta = {
  usage: "lk workspace sync [--force]",
  summary: "Convert the old .lanekit/workspace.json to lanekit.json and move the machine file's lanes into it; write the workspace AGENTS.md from the store's guide, and a CLAUDE.md with the same text",
  mode: "read",
  options: { force: { type: "boolean" } },
};

// The old workspace file of this workspace becomes its lanekit.json, with the same keys.
// Returns what was done, or null when there is nothing to convert.
function convert(project) {
  if (!project.workspace) return null;
  const old = oldWorkspaceFile(project.workspace);
  if (!fs.existsSync(old)) return null;
  const file = workspaceFile(project.workspace);
  if (project.fileKind === "settings" && fs.existsSync(file)) return `${file} still holds the project settings: run lk config migrate, which also removes ${old}`;
  if (!fs.existsSync(file)) fs.writeFileSync(file, `${JSON.stringify(readObject(old), null, 2)}\n`);
  removeOld(old);
  return `converted ${path.relative(project.workspace, old)} to ${file}`;
}

export function run(ctx) {
  const converted = convert(ctx.project);
  const here = converted?.startsWith("converted") ? loadProject(ctx.project.workspace, ctx.project.workspace) : ctx.project;
  const moved = migrateLanes(here);
  const migrated = moved.length ? `moved lane${moved.length === 1 ? "" : "s"} ${moved.join(", ")} from ${machineFile()} to ${workspaceFile(here.workspace)}` : null;
  const written = syncWorkspace(ctx.project, ctx.store.dir, { force: ctx.values.force === true });
  if (written === null && converted === null && migrated === null) throw new UsageError(`the store has no ${GUIDE}: write the workspace guide there first`);
  const lines = [converted, migrated, written === null ? `the store has no ${GUIDE}: no AGENTS.md written` : written.length ? `wrote ${written.join(", ")} in ${ctx.project.workspace}` : "unchanged"].filter(Boolean);
  return {
    text: lines.join("\n"),
    json: { workspace: ctx.project.workspace, written: written ?? [], converted, movedLanes: moved },
  };
}
