import fs from "node:fs";
import path from "node:path";
import { commandNames, loadMeta } from "../src/help.mjs";

const FENCED = /^(`{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm;
const read = (file) => fs.readFileSync(file, "utf8");
const prose = (text) => text.replace(FENCED, "");

// The anchor a git host gives a heading: lower case, punctuation dropped, spaces to hyphens.
export function anchors(text) {
  const seen = new Map();
  return new Set([...prose(text).matchAll(/^#{1,6} +(.+?) *$/gm)].map((m) => {
    const slug = m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n ? `${slug}-${n}` : slug;
  }));
}

export function brokenLinks(file) {
  const bad = [];
  for (const m of prose(read(file)).replace(/`[^`\n]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
    const [target, anchor] = m[1].split("#");
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const to = target ? path.resolve(path.dirname(file), target) : file;
    if (!fs.existsSync(to)) bad.push(m[1]);
    else if (anchor && to.endsWith(".md") && !anchors(read(to)).has(anchor)) bad.push(m[1]);
  }
  return bad;
}

// The first word after `lk` of every usage line.
export async function commandWords() {
  const words = new Set();
  for (const name of commandNames()) {
    for (const line of (await loadMeta(name)).usage.split("\n")) words.add(line.trim().split(/\s+/)[1]);
  }
  words.delete(undefined);
  words.add("help");
  return words;
}
