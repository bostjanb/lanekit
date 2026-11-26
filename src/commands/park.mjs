import fs from "node:fs";
import path from "node:path";
import { stageActivity } from "../activity.mjs";
import { UsageError } from "../errors.mjs";
import { appendSection, oneId, saveOne } from "../items.mjs";
import { released } from "./release.mjs";

const USAGE = "lk park <id> --note <text> [--patch <file>]";

export const meta = {
  usage: USAGE,
  summary: "Give a claimed task back with a note that says where its work is",
  mode: "write",
  options: { note: { type: "string" }, patch: { type: "string" } },
};

export function run(ctx) {
  const id = oneId(ctx, USAGE);
  const { values } = ctx;
  const note = values.note?.trim();
  if (!note) throw new UsageError(`--note is required\nusage: ${USAGE}`);
  const patch = values.patch === undefined ? null : path.resolve(values.patch);
  if (patch !== null && !fs.statSync(patch, { throwIfNoEntry: false })?.isFile()) throw new UsageError(`--patch ${values.patch}: no such file`);
  if (ctx.lane) stageActivity(ctx.store, ctx.actor, "idle", {}, (state) => state.byId.get(id)?.fm.claimed_by === ctx.actor && state.byId.get(id)?.fm.state === "claimed");
  const done = ctx.store.write((state) => {
    const holder = state.byId.get(id)?.fm.claimed_by;
    const rec = released(state, id);
    const lines = [note, ...(patch === null ? [] : [`Patch: ${patch}`]), `Parked by ${holder ?? "-"} at ${new Date().toISOString()}.`];
    const next = { ...rec, body: appendSection(rec.body, "Parked", lines.join("\n\n")) };
    return saveOne(state, next, `park(${id}): ${rec.fm.title}`, { holder });
  });
  return { text: `parked ${id}${patch === null ? "" : ` (patch ${patch})`}`, json: { id, note, patch, claimed_by: done.holder ?? null } };
}
