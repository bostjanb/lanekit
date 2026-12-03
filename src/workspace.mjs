import fs from "node:fs";
import path from "node:path";
import { AGENTS_DIR, STORE_CONFIG } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { gitTry } from "./git.mjs";

export const GUIDE = `${AGENTS_DIR}/AGENTS.md`;
export const MARK = `<!-- Written by lk workspace sync from ${GUIDE} of the store. Change it there. -->`;

// The workspace files and what they hold now, from the guide in the store; null without one.
function generated(storeDir) {
  const source = path.join(storeDir, GUIDE);
  if (!fs.existsSync(source)) return null;
  // CLAUDE.md holds the same text rather than importing AGENTS.md: Claude Code started in a
  // lane would ask, per directory, to allow an import from outside it.
  const text = `${MARK}\n\n${fs.readFileSync(source, "utf8")}`;
  return { "AGENTS.md": text, "CLAUDE.md": text };
}

// Writes the workspace AGENTS.md and a CLAUDE.md with the same text. A file that lk did not
// write is kept unless `force`. Returns the names written; null when the store has no guide.
export function syncWorkspace(project, storeDir, { force = false } = {}) {
  if (!project.workspace) throw new UsageError("this checkout is not in a workspace folder: lk config migrate --workspace <dir> makes one");
  const files = generated(storeDir);
  if (files === null) return null;
  const written = [];
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(project.workspace, name);
    const old = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    if (old === text) continue;
    if (old !== null && !old.startsWith(MARK) && !force) {
      throw new Refused(`${target} was not written by lk: move what it says into ${GUIDE} of the store, then pass --force`);
    }
    fs.writeFileSync(target, text);
    written.push(name);
  }
  return written;
}

const SETTINGS = ["gate", "precheck"];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// The newest store commit since `since` that changed the gate or the precheck of
// config/project.json: { keys, subject }, or null. A commit that created the file changed nothing.
export function settingsChange(storeDir, since = "24.hours.ago") {
  const log = gitTry(["log", `--since=${since}`, "-n", "20", "--format=%H%x09%s", "--", STORE_CONFIG], { cwd: storeDir });
  if (log.code !== 0) return null;
  const read = (rev) => {
    const r = gitTry(["show", `${rev}:${STORE_CONFIG}`], { cwd: storeDir });
    try {
      return r.code === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      return null;
    }
  };
  for (const line of log.stdout.split("\n").filter(Boolean)) {
    const [sha, subject] = line.split("\t");
    const before = read(`${sha}^`);
    const after = read(sha);
    if (before === null || after === null) continue;
    const keys = SETTINGS.filter((k) => !same(before[k], after[k]));
    if (keys.length) return { keys, subject };
  }
  return null;
}

// The subject of the last store commit that changed config/project.json, when lk config set
// or lk config migrate did not make it.
export function handEdit(storeDir) {
  const r = gitTry(["log", "-n", "1", "--format=%s", "--", STORE_CONFIG], { cwd: storeDir });
  const subject = r.code === 0 ? r.stdout.trim() : "";
  return subject === "" || subject.startsWith("config: ") ? null : subject;
}

// Pairs of branch names that one repository cannot hold: a ref cannot be a file and a folder.
export function collisions(names) {
  const list = [...new Set(names.filter(Boolean))];
  return list.flatMap((a) => list.filter((b) => b.startsWith(`${a}/`)).map((b) => [a, b]));
}
