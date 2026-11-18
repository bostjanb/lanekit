import { Refused, UsageError } from "../errors.mjs";
import { gitTry } from "../git.mjs";
import { appendSection, getRecord, oneId, saveOne, updated } from "../items.mjs";

export const meta = {
  usage: "lk reject <id> --note <text>",
  summary: "Send a task in review back to open with a note",
  mode: "write",
  options: { note: { type: "string" } },
};

export function run(ctx) {
  const id = oneId(ctx, "lk reject <id> --note <text>");
  const note = ctx.values.note?.trim();
  if (!note) throw new UsageError("--note is required");
  ctx.store.write((state) => {
    const rec = getRecord(state, id, "task");
    if (rec.fm.state !== "review") throw new Refused(`${id} is ${rec.fm.state}, not review`);
    const next = updated(rec, { state: "open", claimed_by: undefined, claimed_at: undefined, stacked_on: undefined, review_at: undefined, result_red: undefined }, appendSection(rec.body, "Rejected", note));
    return saveOne(state, next, `reject(${id}): ${note}`);
  });
  const cwd = ctx.lane ? ctx.lane.path : ctx.project.root;
  const kept = `refs/wip/rejected/${id}`;
  let warn = "";
  const fetched = gitTry(["fetch", "--quiet", "origin"], { cwd });
  const sha = fetched.code === 0 ? gitTry(["rev-parse", "--verify", "-q", `refs/remotes/origin/review/${id}`], { cwd }) : fetched;
  if (sha.code === 0) {
    const keep = gitTry(["push", "--force", "origin", `${sha.stdout.trim()}:${kept}`], { cwd });
    const drop = keep.code === 0 ? gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd }) : keep;
    if (drop.code !== 0) warn = `\nwarning: review/${id} was not moved to ${kept}: ${drop.stderr.trim()}`;
  }
  return { text: `${id} reopened${warn}`, json: { id, state: "open" } };
}
