import fs from "node:fs";
import { Refused } from "./errors.mjs";

export const MIN_VERSION_FORMAT = /^\d+\.\d+\.\d+$/;

export function version() {
  return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

// Negative when a is older than b. Both are "major.minor.patch".
export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// A write from an lk older than the project's minVersion is refused: the store may hold
// keys that lk does not know.
export function requireMinVersion(project, current = version()) {
  if (project.minVersion && compareVersions(current, project.minVersion) < 0) {
    throw new Refused(`lk ${current} is older than minVersion ${project.minVersion} of project ${project.project}: update lk before writing to its store`);
  }
}
