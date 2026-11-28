#!/usr/bin/env node
// Writes the sample outputs of README.md and docs/*.md from a fresh demo workspace.
// A sample is a fenced block between `<!-- sample:<name> -->` and `<!-- /sample -->`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LK = path.join(ROOT, "bin", "lk.mjs");
const FENCE = "```";
const SAMPLE = /(<!-- sample:([a-z-]+) -->\n)([\s\S]*?)(<!-- \/sample -->)/g;

// What differs between two runs: the clock, and the sync age that follows from it.
export function normalise(text) {
  return text
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g, "2026-01-15 09:30 UTC")
    .replace(/idle since \d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "idle since 2026-01-14 21:30")
    .replace(/synced \d+[smhd] ago/g, "synced 0m ago");
}

export const COMMANDS = { overview: [], next: ["next"], plans: ["plans"], inbox: ["inbox"] };

export function renderSamples() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-samples-")));
  const machine = path.join(dir, "machine.json");
  fs.writeFileSync(machine, JSON.stringify({ machine: "laptop", actor: "laptop" }));
  const env = { ...process.env, LANEKIT_MACHINE: machine, LANEKIT_HOME: path.join(dir, "home"), NO_COLOR: "1", GIT_AUTHOR_NAME: "demo", GIT_AUTHOR_EMAIL: "demo@example.invalid", GIT_COMMITTER_NAME: "demo", GIT_COMMITTER_EMAIL: "demo@example.invalid" };
  const lk = (args, cwd) => execFileSync(process.execPath, [LK, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    const workspace = path.join(dir, "demo");
    lk(["demo", workspace], dir);
    const out = {};
    for (const [name, args] of Object.entries(COMMANDS)) out[name] = normalise(lk(args, workspace)).trimEnd();
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function apply(text, samples) {
  return text.replace(SAMPLE, (_all, open, name, _body, close) => {
    if (!Object.hasOwn(samples, name)) throw new Error(`unknown sample ${name}`);
    return `${open}${FENCE}text\n$ lk${COMMANDS[name].length ? ` ${COMMANDS[name].join(" ")}` : ""}\n${samples[name]}\n${FENCE}\n${close}`;
  });
}

export function sampleFiles() {
  const docs = path.join(ROOT, "docs");
  const files = [path.join(ROOT, "README.md"), ...(fs.existsSync(docs) ? fs.readdirSync(docs).filter((f) => f.endsWith(".md")).map((f) => path.join(docs, f)) : [])];
  return files.filter((f) => fs.readFileSync(f, "utf8").includes("<!-- sample:"));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const samples = renderSamples();
  for (const file of sampleFiles()) {
    const before = fs.readFileSync(file, "utf8");
    const after = apply(before, samples);
    if (after !== before) fs.writeFileSync(file, after);
    console.log(`${after === before ? "unchanged" : "wrote"} ${path.relative(ROOT, file)}`);
  }
}
