import { FrontmatterError, formatLine, parseLine } from "./frontmatter.mjs";
import { Refused } from "./errors.mjs";

export const SECTIONS = ["built", "checks", "proven", "gaps", "questions", "attack", "unverified", "findings"];
export const VERDICTS = ["pass", "fix", "block"];
export const NOTES_LIMIT = 4000;
const LISTS = SECTIONS.filter((s) => s !== "checks" && s !== "questions");
const MODIFIERS = ["blocks", "waits_on"];
const CHECK = /^(.+?): (\d+)\/(\d+)$/;
const GAP_ID = /^[A-Z][A-Z0-9]*-\d+$/;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const flat = (s) => s.replace(/\s+/g, " ").trim();

export function emptyResult() {
  return { verdict: null, built: [], checks: [], proven: [], gaps: [], attack: [], unverified: [], findings: [], questions: [], notes: [] };
}

export function parseResult(text, file = "<result>") {
  const issues = [];
  const warnings = [];
  const result = emptyResult();
  const notes = [];
  let last = null;
  text.split("\n").forEach((raw, i) => {
    if (raw.trim() === "") return;
    const err = (msg) => issues.push(`${file}:${i + 1}: ${msg}`);
    let key;
    let value;
    try {
      [key, value] = parseLine(raw);
    } catch (e) {
      if (!(e instanceof FrontmatterError)) throw e;
      last = null;
      const named = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(raw);
      if (named && (SECTIONS.includes(named[1]) || named[1] === "verdict" || MODIFIERS.includes(named[1]))) {
        err(e.message);
        return;
      }
      notes.push(flat(raw));
      return;
    }
    if (!MODIFIERS.includes(key) && key !== "verdict" && !SECTIONS.includes(key)) {
      last = null;
      notes.push(flat(raw));
      return;
    }
    const values = (Array.isArray(value) ? value : [value]).map(flat);
    if (values.some((v) => v === "")) {
      err(`empty entry in ${key}`);
      return;
    }
    if (MODIFIERS.includes(key)) {
      if (last === null || Array.isArray(value)) err(`${key} belongs directly after one questions entry`);
      else if (Object.hasOwn(last, key)) err(`duplicate ${key} for the question above`);
      else if (!ITEM_ID.test(values[0])) err(`${key} ${values[0]} is not an id or a name`);
      else last[key] = values[0];
      return;
    }
    last = null;
    if (key === "verdict") {
      if (Array.isArray(value) || !VERDICTS.includes(values[0])) err(`verdict "${values.join(", ")}" is not one of ${VERDICTS.join(", ")}`);
      else if (result.verdict !== null) err("duplicate verdict");
      else result.verdict = values[0];
      return;
    }
    for (const v of values) {
      if (key === "checks") {
        const m = CHECK.exec(v);
        if (!m) err(`checks entry "${v}" is not "<name>: <passed>/<total>"`);
        else if (Number(m[2]) > Number(m[3])) err(`checks entry "${v}" passes more than its total`);
        else result.checks.push({ name: m[1], passed: Number(m[2]), total: Number(m[3]) });
      } else if (key === "gaps") {
        if (!GAP_ID.test(v)) err(`gaps entry "${v}" is not a gap id`);
        else result.gaps.push(v);
      } else if (key === "questions") {
        const q = { text: v };
        result.questions.push(q);
        if (!Array.isArray(value)) last = q;
      } else result[key].push(v);
    }
  });
  let used = 0;
  for (const n of notes) {
    const room = NOTES_LIMIT - used;
    if (room <= 0) break;
    const kept = n.length > room ? n.slice(0, room) : n;
    result.notes.push(kept);
    used += kept.length + 1;
  }
  const total = notes.reduce((t, n) => t + n.length + 1, 0);
  if (notes.length) warnings.push(`${file}: ${notes.length} line(s) outside the result grammar kept as notes${total > NOTES_LIMIT ? `, cut to ${NOTES_LIMIT} characters (${total} given)` : ""}`);
  if (issues.length === 0 && result.verdict === null && result.notes.length === 0 && SECTIONS.every((k) => result[k].length === 0)) issues.push(`${file}: the result has no entries`);
  return { issues, warnings, result };
}

const entry = (key, v) => (/^[["]/.test(v) || v !== v.trim() ? formatLine(key, v) : `${key}: ${v}`);

export function canonical(result, questionIds = []) {
  const lines = [];
  if (result.verdict) lines.push(`verdict: ${result.verdict}`);
  for (const key of SECTIONS) {
    if (key === "checks") for (const c of result.checks) lines.push(entry("checks", `${c.name}: ${c.passed}/${c.total}`));
    else if (key === "questions") result.questions.forEach((q, i) => lines.push(entry("questions", `${questionIds[i]} ${q.text}`)));
    else for (const v of result[key]) lines.push(entry(key, v));
  }
  for (const v of result.notes) lines.push(entry("notes", v));
  return lines.join("\n");
}

export function readStored(body) {
  const m = /^## Result[ \t]*$/m.exec(body);
  if (!m) return null;
  const from = m.index + m[0].length;
  const next = /^## /m.exec(body.slice(from));
  const text = body.slice(from, next ? from + next.index : body.length);
  const result = emptyResult();
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let key;
    let value;
    try {
      [key, value] = parseLine(raw);
    } catch {
      continue;
    }
    if (typeof value !== "string") continue;
    if (key === "verdict") {
      if (VERDICTS.includes(value)) result.verdict = value;
    } else if (key === "notes") result.notes.push(value);
    else if (key === "checks") {
      const c = CHECK.exec(value);
      if (c) result.checks.push({ name: c[1], passed: Number(c[2]), total: Number(c[3]) });
    } else if (key === "questions") {
      const q = /^(\S+)(?: (.*))?$/.exec(value);
      if (q) result.questions.push({ id: q[1], text: q[2] ?? "" });
    } else if (LISTS.includes(key)) result[key].push(value);
  }
  return result;
}

export function facts(state, rec) {
  const stored = readStored(rec.body);
  return {
    structured: stored !== null,
    red: rec.fm.result_red === "true",
    openQuestions: stored ? stored.questions.filter((q) => state.byId.get(q.id)?.fm.state === "open").length : 0,
    unverified: stored ? stored.unverified.length > 0 : false,
  };
}

export const failing = (result) => result.checks.filter((c) => c.passed < c.total);

export function checkTotals(result) {
  return result.checks.reduce((t, c) => ({ passed: t.passed + c.passed, total: t.total + c.total }), { passed: 0, total: 0 });
}

export function summaryOf(result) {
  const t = checkTotals(result);
  return `${result.built.length} built${result.checks.length ? `, checks ${t.passed}/${t.total}` : ""}`;
}

export function refuseRed(rec, force) {
  if (rec.fm.result_red !== "true" || force) return;
  const names = failing(readStored(rec.body) ?? emptyResult()).map((c) => `${c.name} ${c.passed}/${c.total}`);
  throw new Refused(`${rec.stem} has a red result (failing checks: ${names.join(", ") || "unknown"}); fix it, or use --force to land it anyway`);
}
