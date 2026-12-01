import fs from "node:fs";
import path from "node:path";

export const stateFile = (home) => path.join(home, "state.json");

function read(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")) ?? {};
  } catch {
    return {};
  }
}

function write(home, json) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "state.json"), `${JSON.stringify(json, null, 2)}\n`);
}

export function readActive(home) {
  return read(home).activeProject ?? null;
}

export function writeActive(home, activeProject) {
  write(home, { ...read(home), activeProject });
}

// The tier of the last session on this machine that claimed with --tier, per project.
export function readSessionTier(home, project) {
  return read(home).sessionTier?.[project] ?? null;
}

export function writeSessionTier(home, project, tier) {
  const json = read(home);
  if (json.sessionTier?.[project] === tier) return;
  write(home, { ...json, sessionTier: { ...json.sessionTier, [project]: tier } });
}

// The workspaces of this host, as the entries of the machine file's old "projects":
// [{ name, path, priority?, group? }].
export function readWorkspaces(home) {
  const list = read(home).workspaces;
  return Array.isArray(list) ? list : [];
}

export function writeWorkspaces(home, workspaces) {
  write(home, { ...read(home), workspaces });
}
