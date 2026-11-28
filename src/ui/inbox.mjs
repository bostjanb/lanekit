import { numberOf } from "../items.mjs";
import { styler } from "../term.mjs";

export function entryOf(rec, digest) {
  const recommended = digest.options.filter((o) => o.key === digest.recommended).map((o) => ({ ...o, recommended: true }));
  const others = digest.options.filter((o) => o.key !== digest.recommended).map((o) => ({ ...o, recommended: false }));
  return {
    id: digest.id,
    kind: rec.fm.kind,
    created: rec.fm.created ?? "",
    question: digest.question,
    summary: rec.fm.summary ?? null,
    blocks: digest.blocked.length,
    options: [...recommended, ...others],
  };
}

export function oldestFirst(entries) {
  return [...entries].sort((a, b) => a.created.localeCompare(b.created) || numberOf(a.id) - numberOf(b.id) || a.id.localeCompare(b.id));
}

export function initialView(entries, owner) {
  return { entries, owner, cursor: 0, mode: "browse", notes: {}, draft: "", message: "" };
}

export function toKey(ch, key = {}) {
  return { name: key.name ?? ch ?? "", ch: ch ?? "", ctrl: Boolean(key.ctrl), shift: Boolean(key.shift) };
}

export const PRINTABLE = /^[^\u0000-\u001f\u007f]$/u;

// Pure: one key in, the next view and at most one action out. Only an option answer and its
// note can change the store; everything else moves the cursor or edits the note draft.
export function reduce(view, key) {
  const at = view.entries[view.cursor];
  if (key.ctrl && key.name === "c") return { view, action: { type: "quit" } };
  if (view.mode === "note") {
    if (key.name === "return" || key.name === "enter") {
      const notes = { ...view.notes };
      if (view.draft.trim()) notes[at.id] = view.draft.trim();
      else delete notes[at.id];
      return { view: { ...view, notes, mode: "browse", draft: "", message: notes[at.id] ? `note kept for ${at.id}; press an option number to answer` : `no note for ${at.id}` }, action: null };
    }
    if (key.name === "escape") return { view: { ...view, mode: "browse", draft: "", message: "" }, action: null };
    if (key.name === "backspace") return { view: { ...view, draft: [...view.draft].slice(0, -1).join("") }, action: null };
    if (!key.ctrl && PRINTABLE.test(key.ch)) return { view: { ...view, draft: view.draft + key.ch }, action: null };
    return { view, action: null };
  }
  if (key.name === "q" || key.name === "escape") return { view, action: { type: "quit" } };
  if (!at) return { view, action: null };
  if (key.name === "up" || key.name === "k") return { view: { ...view, cursor: Math.max(0, view.cursor - 1), message: "" }, action: null };
  if (key.name === "down" || key.name === "j") return { view: { ...view, cursor: Math.min(view.entries.length - 1, view.cursor + 1), message: "" }, action: null };
  if (key.name === "n") return { view: { ...view, mode: "note", draft: view.notes[at.id] ?? "", message: "" }, action: null };
  if (/^[1-9]$/.test(key.ch)) {
    const option = at.options[Number(key.ch) - 1];
    if (!option) {
      const why = at.options.length ? `${at.id} has no option ${key.ch}` : `${at.id} has no options; answer it with lk answer ${at.id} <text>`;
      return { view: { ...view, message: why }, action: null };
    }
    return { view, action: { type: "answer", id: at.id, key: option.key, note: view.notes[at.id] } };
  }
  return { view, action: null };
}

function wrap(text, width, indent) {
  const room = Math.max(20, width - indent.length);
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > room) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l);
}

// `keys: false` leaves the key hints and the message to the caller (the console's footer).
export function renderInbox(view, { width = 100, interactive = false, colour = false, keys = true } = {}) {
  const s = styler(colour);
  const n = view.entries.length;
  if (!n) return [`No questions wait on ${view.owner}.`, ...(interactive && keys ? ["", "[q] quit", view.message].filter(Boolean) : [])].join("\n");
  const out = [s.bold(`Inbox: ${n} question${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} on ${view.owner}, oldest first`), ""];
  view.entries.forEach((e, i) => {
    const marked = interactive && i === view.cursor;
    const head = `${i + 1}. ${e.id}  ${e.created}  ${e.kind}${e.blocks ? `  blocks ${e.blocks}` : ""}`;
    out.push(`${marked ? s.cyan("› ") : "  "}${marked ? s.bold(head) : head}`);
    out.push(...wrap(e.question, width, "     "));
    if (e.summary) out.push(...wrap(e.summary, width, "     ").map((l) => s.dim(l)));
    e.options.forEach((o, k) => out.push(`     ${k + 1}) ${o.key}  ${o.text}${o.recommended ? s.green("  (recommended)") : ""}`));
    if (view.notes[e.id]) out.push(...wrap(`Note: ${view.notes[e.id]}`, width, "     "));
    out.push("");
  });
  if (!interactive) {
    out.push("Answer in a terminal with lk ui, or with lk answer <id> <key or text>.");
    return out.join("\n");
  }
  const at = view.entries[view.cursor];
  if (view.mode === "note") out.push(`Note for ${at.id}: ${view.draft}_`);
  if (!keys) return out.join("\n");
  out.push(s.dim(view.mode === "note" ? "[Enter] keep the note  [Esc] cancel" : "[1-9] answer the marked question  [n] note  [↑↓ or j k] move  [q] quit"));
  if (view.message) out.push(view.message);
  return out.join("\n");
}

// The store-bound loop without a terminal: load() returns the entries, answer() writes one
// answer and returns the line to show. The TTY driver only feeds keys and draws screens.
export function createSession({ owner, load, answer }) {
  let view = initialView(load(), owner);
  return {
    view: () => view,
    screen: (opts = {}) => renderInbox(view, { ...opts, interactive: true }),
    print: (opts = {}) => renderInbox(view, { ...opts, interactive: false }),
    step(key) {
      const { view: next, action } = reduce(view, key);
      view = next;
      if (action?.type === "quit") return false;
      if (action?.type === "answer") {
        let message;
        try {
          message = answer(action.id, action.key, action.note);
        } catch (e) {
          message = `${action.id}: ${e.message}`;
        }
        const entries = load();
        const notes = { ...view.notes };
        if (!entries.some((e) => e.id === action.id)) delete notes[action.id];
        view = { ...view, entries, notes, cursor: Math.min(view.cursor, Math.max(0, entries.length - 1)), message };
      }
      return true;
    },
  };
}
