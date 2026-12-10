import { FrontmatterError, formatLine, parseLine } from "./frontmatter.mjs";
import { Refused } from "./errors.mjs";

export const SECTIONS = ["built", "checks", "proven", "gaps", "questions", "attack", "unverified", "findings"];
export const VERDICTS = ["pass", "fix", "block"];
export const NOTES_LIMIT = 4000;
// How many line numbers the notes warning names before it counts the rest.
const LINES_SHOWN = 10;
const LISTS = SECTIONS.filter((s) => s !== "checks" && s !== "questions");
const MODIFIERS = ["blocks", "waits_on"];
const KEYS = [...SECTIONS, "verdict", ...MODIFIERS];
// The first word of a line when a colon follows it with no letter or digit between the two:
// whatever stands before the word (whitespace, a list or quote marker, a ticked box, emphasis
// marks).
const NAMED = /^(?:\[[xX]\]|[^A-Za-z])*([A-Za-z]+(?:_[A-Za-z]+)*)[^A-Za-z0-9:]*:/;
const CHECK = /^(.+?): (\d+)\/(\d+)(?:, (\d+) skipped)?$/;

const checkOf = (m) => ({ name: m[1], passed: Number(m[2]), total: Number(m[3]), ...(Number(m[4]) > 0 ? { skipped: Number(m[4]) } : {}) });
const skippedOf = (c) => c.skipped ?? 0;
const GAP_ID = /^[A-Z][A-Z0-9]*-\d+$/;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const flat = (s) => s.replace(/\s+/g, " ").trim();
// A line as it was given, in quotes, with what cannot be seen (a tab, a byte order mark) escaped.
const shown = (s) => JSON.stringify(s).replace(/\p{C}|(?! )\p{Z}/gu, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, "0")}`);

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
    const note = (text, line) => {
      last = null;
      notes.push({ text, line });
    };
    // A line that names a section, verdict or a modifier is never a note: when it does not
    // parse, a failing check or a verdict would be lost without a word.
    const named = NAMED.exec(raw);
    const name = named ? named[1].toLowerCase() : null;
    const known = KEYS.includes(name);
    if (known && !raw.startsWith(`${name}:`)) {
      last = null;
      err(`the ${name} line must start with "${name}: " in lower case, got ${shown(raw)}`);
      return;
    }
    let key;
    let value;
    try {
      [key, value] = parseLine(raw);
    } catch (e) {
      if (!(e instanceof FrontmatterError)) throw e;
      last = null;
      if (known) err(e.message);
      else note(flat(raw), i + 1);
      return;
    }
    if (!known && key !== "notes") {
      note(flat(raw), i + 1);
      return;
    }
    const values = (Array.isArray(value) ? value : [value]).map(flat);
    if (values.some((v) => v === "")) {
      err(`empty entry in ${key}`);
      return;
    }
    // A stored note given again: the text without the prefix, and no warning for it.
    if (key === "notes") {
      for (const v of values) note(v, null);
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
      if (Array.isArray(value)) err("verdict takes one value, not a list");
      else if (!VERDICTS.includes(values[0])) err(`verdict "${values[0]}" is not one of ${VERDICTS.join(", ")}`);
      else if (result.verdict !== null) err("duplicate verdict");
      else result.verdict = values[0];
      return;
    }
    for (const v of values) {
      if (key === "checks") {
        const m = CHECK.exec(v);
        if (!m) err(`checks entry "${v}" is not "<name>: <passed>/<total>" or "<name>: <passed>/<total>, <n> skipped"`);
        else if (Number(m[2]) + Number(m[4] ?? 0) > Number(m[3])) err(`checks entry "${v}" ${Number(m[4]) > 0 ? "passes and skips" : "passes"} more than its total`);
        else result.checks.push(checkOf(m));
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
  // The limit is on the notes joined by one line break each; a note holds no line break. A cut
  // leaves no half of a surrogate pair and no whitespace at the end.
  const given = notes.map((n) => n.text).join("\n");
  const cut = given.length > NOTES_LIMIT;
  result.notes = (cut ? given.slice(0, NOTES_LIMIT).replace(/[\uD800-\uDBFF]$/, "").trimEnd() : given).split("\n").filter((n) => n !== "");
  const outside = notes.filter((n) => n.line !== null).map((n) => n.line);
  if (outside.length) warnings.push(`${file}: ${outside.length} line(s) outside the result grammar kept as notes (${outside.length === 1 ? "line" : "lines"} ${outside.slice(0, LINES_SHOWN).join(", ")}${outside.length > LINES_SHOWN ? ` and ${outside.length - LINES_SHOWN} more` : ""})`);
  if (cut) warnings.push(`${file}: the notes are cut to ${NOTES_LIMIT} characters (${given.length} given), ${result.notes.length} of ${notes.length} stored`);
  if (issues.length === 0 && result.verdict === null && result.notes.length === 0 && SECTIONS.every((k) => result[k].length === 0)) issues.push(`${file}: the result has no entries`);
  return { issues, warnings, result };
}

const entry = (key, v) => (/^[["]/.test(v) || v !== v.trim() ? formatLine(key, v) : `${key}: ${v}`);

export function canonical(result, questionIds = []) {
  const lines = [];
  if (result.verdict) lines.push(`verdict: ${result.verdict}`);
  for (const key of SECTIONS) {
    if (key === "checks") for (const c of result.checks) lines.push(entry("checks", `${c.name}: ${c.passed}/${c.total}${skippedOf(c) ? `, ${c.skipped} skipped` : ""}`));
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
      if (c) result.checks.push(checkOf(c));
    } else if (key === "questions") {
      const q = /^(\S+)(?: (.*))?$/.exec(value);
      if (q) result.questions.push({ id: q[1], text: q[2] ?? "" });
    } else if (LISTS.includes(key)) result[key].push(value);
  }
  return result;
}

const LEADING_ID = /^([A-Z][A-Z0-9]*-\d+)(?:\s+|$)/;

// The question already in the store that a result's questions entry repeats, or null.
// Leading ids of questions are a chain: the first open one wins. With none open, the first
// one only when the entry adds no new text (nothing left, or its title or stored text);
// a follow-up to an answered question is a new question.
// Without leading ids, an open question of the task's stored result with the same text.
export function reusedQuestion(state, rec, q) {
  const chain = [];
  let rest = q.text;
  for (let m = LEADING_ID.exec(rest); m && state.byId.get(m[1])?.fm.kind === "question"; m = LEADING_ID.exec(rest)) {
    chain.push(state.byId.get(m[1]));
    rest = rest.slice(m[0].length);
  }
  const storedQuestions = readStored(rec.body)?.questions ?? [];
  if (chain.length) {
    const open = chain.find((r) => r.fm.state === "open");
    if (open) return { id: open.stem, text: rest || flat(String(open.fm.title)) };
    const first = chain[0];
    const title = flat(String(first.fm.title));
    const known = rest === "" || rest === title || storedQuestions.some((e) => e.id === first.stem && e.text === rest);
    return known ? { id: first.stem, text: rest || title } : null;
  }
  for (const earlier of storedQuestions) {
    const r = state.byId.get(earlier.id);
    if (r?.fm.kind !== "question" || r.fm.state !== "open") continue;
    if (flat(String(r.fm.title)) === q.text || earlier.text === q.text) return { id: r.stem, text: q.text };
  }
  return null;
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

export const isRed = (c) => c.passed + skippedOf(c) < c.total;

export const failing = (result) => result.checks.filter(isRed);

export const checkText = (c) => `${c.passed}/${c.total}${skippedOf(c) ? ` (${c.skipped} skipped)` : ""}`;

export function checkTotals(result) {
  const t = result.checks.reduce((t, c) => ({ passed: t.passed + c.passed, total: t.total + c.total, skipped: t.skipped + skippedOf(c) }), { passed: 0, total: 0, skipped: 0 });
  return t.skipped ? t : { passed: t.passed, total: t.total };
}

export function summaryOf(result) {
  const t = checkTotals(result);
  return `${result.built.length} built${result.checks.length ? `, checks ${checkText(t)}` : ""}`;
}

export function refuseRed(rec, force) {
  if (rec.fm.result_red !== "true" || force) return;
  const names = failing(readStored(rec.body) ?? emptyResult()).map((c) => `${c.name} ${checkText(c)}`);
  throw new Refused(`${rec.stem} has a red result (failing checks: ${names.join(", ") || "unknown"}); fix it, or use --force to land it anyway`);
}
