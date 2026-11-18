import { UsageError } from "./errors.mjs";

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ENTRY = /^([^=]*)=(.*)$/;

export function normaliseOption(raw) {
  const m = ENTRY.exec(raw);
  return m ? `${m[1].trim()}=${m[2].trim()}` : raw;
}

export function optionsOf(fm) {
  if (!Array.isArray(fm.options)) return [];
  return fm.options.map((e) => ENTRY.exec(e)).filter((m) => m && KEY.test(m[1]) && m[2].trim() !== "").map((m) => ({ key: m[1], text: m[2] }));
}

export function optionDefects(fm) {
  const out = [];
  const keys = [];
  if (Array.isArray(fm.options)) {
    for (const e of fm.options) {
      const m = ENTRY.exec(e);
      if (!m || !KEY.test(m[1])) out.push(`options entry "${e}" is not <key>=<text> with a one-word key`);
      else if (m[2].trim() === "") out.push(`options entry "${e}" has no text`);
      else if (keys.some((k) => k.toLowerCase() === m[1].toLowerCase())) out.push(`options key ${m[1]} appears twice`);
      else keys.push(m[1]);
    }
    if (fm.options.length < 2) out.push("options needs at least two entries");
  }
  for (const k of ["recommended", "answer_option"]) {
    if (fm[k] === undefined || Array.isArray(fm[k])) continue;
    if (fm.options === undefined) out.push(`${k} ${fm[k]} needs options`);
    else if (Array.isArray(fm.options) && !keys.includes(fm[k])) out.push(`${k} ${fm[k]} is not one of the options ${keys.join(", ")}`);
  }
  return out;
}

export function choiceFields(values) {
  const options = (values.option ?? []).map(normaliseOption);
  const recommended = values.default;
  if (recommended !== undefined && options.length === 0) throw new UsageError("--default needs --option");
  const fields = { options: options.length ? options : undefined, recommended };
  const defects = optionDefects(fields);
  if (defects.length) throw new UsageError(defects.join("\n"));
  return fields;
}

export function chosen(fm, answer) {
  const word = answer.trim().toLowerCase();
  return optionsOf(fm).find((o) => o.key.toLowerCase() === word) ?? null;
}

export function inlineOptions(fm) {
  const options = optionsOf(fm);
  if (!options.length) return "";
  const parts = options.map((o) => `${o.key}) ${o.text}`);
  return `${parts.join("  ")}${fm.recommended === undefined ? "" : `  recommended: ${fm.recommended}`}`;
}
