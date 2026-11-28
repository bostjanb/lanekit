import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { UsageError } from "../errors.mjs";
import { appendLog, buildEntries, countersText, getRecord, recordText, saveOne, updated } from "../items.mjs";

const MOVES = {
  pause: { from: ["proposed", "active"], to: "paused", past: "paused" },
  resume: { from: ["paused", "waiting"], to: "active", past: "resumed" },
  drop: { from: ["draft", "proposed", "active", "paused", "waiting"], to: "dropped", past: "dropped" },
  reopen: { from: ["done", "dropped"], to: "active", past: "reopened" },
  done: { from: ["proposed", "active", "paused", "waiting"], to: "done", past: "done" },
  rework: { from: ["proposed", "active", "paused", "waiting"], to: "draft", past: "sent back to draft" },
};

export const meta = {
  usage: "lk plan pause|resume|drop|reopen|done|rework <key> [--note <text>]\n  lk plan new --draft <title> [--body <text> | --edit]",
  summary: "Move a plan between draft, proposed, active, paused, done and dropped, or start a draft plan",
  mode: "write",
  options: {
    note: { type: "string" },
    draft: { type: "boolean" },
    body: { type: "string" },
    edit: { type: "boolean" },
  },
};

export function movePlan(state, key, verb, note, actor) {
  const move = MOVES[verb];
  const rec = getRecord(state, key, "plan");
  if (!move.from.includes(rec.fm.state)) throw new UsageError(`${key} is ${rec.fm.state}; lk plan ${verb} needs ${move.from.join(" or ")}`);
  const line = note ? `- ${new Date().toISOString().slice(0, 10)} ${actor}: ${move.past}: ${note}` : null;
  const next = updated(rec, { state: move.to }, line ? appendLog(rec.body, line) : rec.body);
  return saveOne(state, next, `plan(${key}): ${move.past}${note ? `: ${note.length > 60 ? `${note.slice(0, 57)}...` : note}` : ""}`, { id: key, state: move.to });
}

function editBody() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lk-plan-")), "plan.md");
  fs.writeFileSync(file, "");
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const r = spawnSync("sh", ["-c", `${editor} "$1"`, "sh", file], { stdio: "inherit" });
  const text = r.status === 0 ? fs.readFileSync(file, "utf8").trim() : null;
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  if (text === null) throw new UsageError(`${editor} failed`);
  return text;
}

export function draftPlan(state, title, body) {
  const built = buildEntries(state, [{ kind: "plan", state: "draft", title, body: body || undefined }]);
  const [rec] = built.records;
  return { writes: { [rec.file]: recordText(rec), "counters.json": countersText(built.counters) }, message: `plan(${rec.stem}): new draft`, result: { id: rec.stem } };
}

function newDraft(ctx) {
  const { positionals, values } = ctx;
  const title = positionals.slice(1).join(" ").trim();
  if (!values.draft || !title) throw new UsageError("usage: lk plan new --draft <title> [--body <text> | --edit]");
  if (values.body !== undefined && values.edit) throw new UsageError("--body and --edit exclude each other");
  const body = values.edit ? editBody() : values.body;
  const result = ctx.store.write((state) => draftPlan(state, title, body));
  return { text: result.id, json: { id: result.id, state: "draft" } };
}

export function run(ctx) {
  const [verb, key, ...extra] = ctx.positionals;
  if (verb === "new") return newDraft(ctx);
  if (!MOVES[verb] || !key || extra.length) throw new UsageError("usage: lk plan pause|resume|drop|reopen|done|rework <key> [--note <text>]");
  const note = ctx.values.note?.replace(/\s*\n\s*/g, " ").trim();
  const result = ctx.store.write((state) => movePlan(state, key, verb, note, ctx.actor));
  return { text: `${key} ${result.state}`, json: result };
}
