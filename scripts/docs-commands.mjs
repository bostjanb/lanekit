#!/usr/bin/env node
// Writes docs/commands.md from the `meta` block of every command.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandNames, loadMeta } from "../src/help.mjs";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "commands.md");

// A command that no group names is listed under the last heading.
export const GROUPS = [
  ["Seeing the state", ["overview", "status", "ui", "plans", "results", "inbox", "graph", "report", "status-page", "portfolio"]],
  ["Doing a task", ["next", "start", "brief", "claim", "note", "precheck", "done", "land", "release", "park", "exclusive"]],
  ["Questions", ["ask", "block", "answer"]],
  ["Plans", ["plan-check", "plan-apply", "plan-show", "plan-export", "plan-state", "plan-after"]],
  ["Items", ["new", "show", "set", "id", "check"]],
  ["Review work", ["accept", "reject", "bundle", "reconcile"]],
  ["The worker", ["run", "worker", "pause", "resume"]],
  ["Hosts", ["host", "project-priority"]],
  ["Setup and lanes", ["demo", "init", "lane-create", "lane-add", "lane-list", "lane-free", "lane-remove", "machine-sync", "up", "down"]],
  ["Settings and the store", ["config-get", "config-set", "config-migrate", "workspace-sync", "sync", "store-init", "agent-guide"]],
  ["Gaps", ["gap-new", "gap-list", "gap-show", "gap-close", "gap-verify", "gap-check"]],
];
const REST = "More commands";

const HEAD = `# Commands

This page is written by \`npm run docs:commands\` from the usage and the summary that each
command carries, the same text that \`lk help\` and \`lk <command> --help\` print. Do not edit
it by hand.

Every command accepts \`--json\` for machine-readable output and \`--project <dir>\` to start
the search for the project in another folder (\`lk init\` and \`lk run\` read \`--project\` as a
project name). Read commands also accept \`--offline\`, which skips the sync. Exit codes: 0
ok, 1 usage or validation error, 2 operation refused, for example a lost claim race.
\`lk --version\` prints the version of the lk you run.`;

const cell = (text) => text.replaceAll("|", "\\|");

function row(meta) {
  const usage = meta.usage.split("\n").map((line) => `\`${cell(line.trim())}\``).join("<br>");
  return `| ${usage} | ${cell(meta.summary)} |`;
}

export async function render() {
  const names = commandNames();
  const grouped = new Set(GROUPS.flatMap(([, list]) => list));
  const rest = names.filter((name) => !grouped.has(name));
  const out = [HEAD];
  for (const [title, list] of [...GROUPS, [REST, rest]]) {
    const rows = [];
    for (const name of list.filter((n) => names.includes(n))) rows.push(row(await loadMeta(name)));
    if (rows.length) out.push(`## ${title}`, ["| Command | What it does |", "| --- | --- |", ...rows].join("\n"));
  }
  return `${out.join("\n\n")}\n`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await render();
  const before = fs.existsSync(FILE) ? fs.readFileSync(FILE, "utf8") : "";
  if (text !== before) fs.writeFileSync(FILE, text);
  console.log(`${text === before ? "unchanged" : "wrote"} docs/commands.md`);
}
