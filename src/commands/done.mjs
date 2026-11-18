import { Refused } from "../errors.mjs";
import { stillOpen } from "../gaps.mjs";
import { appendRun, asList, getRecord, oneId, saveOne, updated } from "../items.mjs";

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
  return store.write((state) => {
    const rec = getRecord(state, id, "task");
    const allowed = landed ? ["claimed", "review"] : ["claimed"];
    if (!allowed.includes(rec.fm.state)) throw new Refused(`${id} is ${rec.fm.state}; cannot move it to ${to}`);
    const parts = [new Date().toISOString(), actor, to];
    if (commits !== undefined) parts.push(`commits=${one(commits)}`);
    if (result !== undefined) parts.push(`result=${one(result)}`);
    const line = `- ${parts.join(" ")}${note !== undefined ? ` — ${one(note)}` : ""}`;
    const next = updated(rec, { state: to }, appendRun(rec.body, line));
    const openGaps = landed ? stillOpen(state, asList(rec.fm.closes)) : [];
    return saveOne(state, next, `done(${id}): ${note !== undefined ? one(note) : rec.fm.title}`, { to, openGaps });
  });
}

export function reminderLines(id, openGaps) {
  return openGaps.map((g) => `reminder: ${id} closes ${g}, which is still open: run lk gap close ${g} and commit it`);
}

export function run(ctx) {
  const id = oneId(ctx, "lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]");
  const { to, openGaps } = markDone(ctx.store, id, ctx.actor, ctx.values);
  return { text: [`${id} -> ${to}`, ...reminderLines(id, openGaps)].join("\n"), json: { id, state: to, openGaps } };
}
