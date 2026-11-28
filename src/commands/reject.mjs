import { Refused, UsageError } from "../errors.mjs";
import { gitTry } from "../git.mjs";
import { appendSection, getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk reject <id> --note <text>",
  summary: "Send a task in review back to open with a note",
  mode: "write",
  options: { note: { type: "string" } },
};

// Sends a task in review back to open with a note, and moves its review branch to
// refs/wip/rejected/<id> (SPEC 8.6). Returns a warning when the branch could not be moved.
export function reopen(ctx, cwd, id, note) {
  ctx.store.write((state) => {
    const rec = getRecord(state, id, "task");
    if (rec.fm.state !== "review") throw new Refused(`${id} is ${rec.fm.state}, not review`);
    const next = updated(rec, { state: "open", claimed_by: undefined, claimed_at: undefined, stacked_on: undefined, review_at: undefined, result_red: undefined }, appendSection(rec.body, "Rejected", note));
    return saveOne(state, next, `reject(${id}): ${note.split("\n")[0]}`);
  });
  const kept = `refs/wip/rejected/${id}`;
  const fetched = gitTry(["fetch", "--quiet", "origin"], { cwd });
  const sha = fetched.code === 0 ? gitTry(["rev-parse", "--verify", "-q", `refs/remotes/origin/review/${id}`], { cwd }) : fetched;
  if (sha.code !== 0) return null;
  const keep = gitTry(["push", "--force", "origin", `${sha.stdout.trim()}:${kept}`], { cwd });
  const drop = keep.code === 0 ? gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd }) : keep;
  return drop.code === 0 ? null : `review/${id} was not moved to ${kept}: ${drop.stderr.trim()}`;
}

export function run(ctx) {
  const id = oneId(ctx, "lk reject <id> --note <text>");
  const note = ctx.values.note?.trim();
  if (!note) throw new UsageError("--note is required");
  const warn = reopen(ctx, ctx.lane ? ctx.lane.path : ctx.project.root, id, note);
  return { text: `${id} reopened${warn ? `\nwarning: ${warn}` : ""}`, json: { id, state: "open" } };
}
