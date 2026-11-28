import { UsageError } from "../errors.mjs";
import { afterHold } from "../eligibility.mjs";
import { afterDefect, asList, getRecord, saveOne, updated } from "../items.mjs";

const USAGE = "lk plan after <key> [add|rm <ref>]";

export const meta = {
  usage: USAGE,
  summary: "The owner's sequencing: the plan's tasks wait until each <plan>, <plan>:<phase> or <id> it is after is over; without add or rm, list the entries",
  mode: "write",
  options: {},
};

// The plans a plan waits for through `after`, an entry by id counted as its plan.
function before(state, key) {
  return asList(state.byId.get(key)?.fm.after).map((ref) => {
    const rec = state.byId.get(String(ref).split(":")[0]);
    return rec?.fm.kind === "plan" ? rec.stem : rec?.fm.plan;
  }).filter(Boolean);
}

function waitsFor(state, from, key) {
  const seen = new Set();
  const todo = [from];
  while (todo.length) {
    const at = todo.pop();
    if (at === key) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    todo.push(...before(state, at));
  }
  return false;
}

// One store change, for the command and the console alike.
export function editAfter(state, key, verb, ref) {
  const plan = getRecord(state, key, "plan");
  const now = asList(plan.fm.after).map(String);
  let next;
  if (verb === "add") {
    if (now.includes(ref)) throw new UsageError(`${key} is already after ${ref}`);
    const defect = afterDefect(state, key, ref);
    if (defect) throw new UsageError(`after ${ref}: ${defect}`);
    const rec = state.byId.get(ref.split(":")[0]);
    if (rec.fm.state === "dropped") throw new UsageError(`${ref} is dropped`);
    const other = rec.fm.kind === "plan" ? rec.stem : rec.fm.plan;
    if (other !== undefined && waitsFor(state, other, key)) throw new UsageError(`${other} is already after ${key}; the two would wait for each other`);
    next = [...now, ref];
  } else {
    if (!now.includes(ref)) throw new UsageError(`${key} is not after ${ref}`);
    next = now.filter((r) => r !== ref);
  }
  const rec = updated(plan, { after: next.length ? next : undefined });
  return saveOne(state, rec, `plan(${key}): ${verb === "add" ? "after" : "no longer after"} ${ref}`, { id: key, after: next });
}

const lines = (state, key, after) => (after.length ? after.map((ref) => `${ref}  ${afterHold(state, ref) ?? "over"}`) : [`${key} is after nothing`]);

export function run(ctx) {
  const [key, verb, ref, ...extra] = ctx.positionals;
  if (!key || extra.length || (verb !== undefined && (!["add", "rm"].includes(verb) || !ref))) throw new UsageError(`usage: ${USAGE}`);
  if (verb === undefined) {
    const state = ctx.store.load();
    const after = asList(getRecord(state, key, "plan").fm.after).map(String);
    return { text: lines(state, key, after).join("\n"), json: { id: key, after: after.map((r) => ({ ref: r, hold: afterHold(state, r) })) } };
  }
  const result = ctx.store.write((state) => editAfter(state, key, verb, ref));
  return { text: `${key} is after ${result.after.join(", ") || "nothing"}`, json: result };
}
