import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "commands");

export function commandNames() {
  return fs.readdirSync(DIR).filter((n) => n.endsWith(".mjs")).map((n) => n.slice(0, -4)).sort();
}

export function isCommand(name) {
  return /^[a-z]+(-[a-z]+)?$/.test(name) && fs.existsSync(path.join(DIR, `${name}.mjs`));
}

export async function loadMeta(name) {
  return (await import(`./commands/${name}.mjs`)).meta;
}

export async function usageText(name) {
  const meta = await loadMeta(name);
  return `${meta.usage}\n  ${meta.summary}`;
}

export async function helpText() {
  const lines = ["usage: lk <command> [options]    (lk <command> --help for one command)", ""];
  for (const name of commandNames()) {
    const meta = await loadMeta(name);
    lines.push(meta.usage, `  ${meta.summary}`);
  }
  lines.push("", "All commands accept --json and --project <dir>; read commands also --offline.");
  return lines.join("\n");
}
