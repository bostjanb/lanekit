import { Refused } from "../errors.mjs";
import { appendRun, getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]",
  summary: "Move a task to review, or to landed with --landed",
  mode: "write",
  options: {
    landed: { type: "boolean" },
    commits: { type: "string" },
    result: { type: "string" },
    note: { type: "string" },
  },
};

const one = (s) => s.replace(/\s*\n\s*/g, " ");

export function markDone(store, id, actor, { landed, commits, result, note }) {
  const to = landed ? "landed" : "review";
  store.write((state) => {
    const rec = getRecord(state, id, "task");
    const allowed = landed ? ["claimed", "review"] : ["claimed"];
    if (!allowed.includes(rec.fm.state)) throw new Refused(`${id} is ${rec.fm.state}; cannot move it to ${to}`);
    const parts = [new Date().toISOString(), actor, to];
    if (commits !== undefined) parts.push(`commits=${one(commits)}`);
    if (result !== undefined) parts.push(`result=${one(result)}`);
    const line = `- ${parts.join(" ")}${note !== undefined ? ` — ${one(note)}` : ""}`;
    const next = updated(rec, { state: to }, appendRun(rec.body, line));
    return saveOne(state, next, `done(${id}): ${note !== undefined ? one(note) : rec.fm.title}`);
  });
  return to;
}

export function run(ctx) {
  const id = oneId(ctx, "lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]");
  const to = markDone(ctx.store, id, ctx.actor, ctx.values);
  return { text: `${id} -> ${to}`, json: { id, state: to } };
}
