import fs from "node:fs";
import path from "node:path";
import { Refused } from "./errors.mjs";

export function runFiles(home, project, lane) {
  const dir = path.join(home, "runs", project);
  const base = path.join(dir, lane);
  return { dir, journal: `${base}.json`, outcome: `${base}.outcome.json`, result: `${base}.result`, log: `${base}.log`, lane: `${base}.lane.json` };
}

// What the runner keeps about a lane across tasks: `failures`, the tasks in a row that
// ended in needs-input.
export function readLaneState(file) {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    return { failures: Number.isInteger(json.failures) && json.failures > 0 ? json.failures : 0 };
  } catch {
    return { failures: 0 };
  }
}

export function readJournal(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Refused(`journal ${file} is unreadable: ${e.message}`);
  }
}

export function writeJournal(file, journal) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, `${JSON.stringify(journal, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), "r");
    fs.fsyncSync(dirFd);
    fs.closeSync(dirFd);
  } catch {}
}

export function appendLog(file, text) {
  fs.appendFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
}
