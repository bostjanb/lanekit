import fs from "node:fs";
import path from "node:path";

export function readActive(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")).activeProject ?? null;
  } catch {
    return null;
  }
}

export function writeActive(home, activeProject) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "state.json"), `${JSON.stringify({ activeProject }, null, 2)}\n`);
}
