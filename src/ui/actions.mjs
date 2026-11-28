import { editAfter } from "../commands/plan-after.mjs";
import { draftPlan, movePlan } from "../commands/plan-state.mjs";
import { setKeys } from "../commands/set.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { getRecord } from "../items.mjs";

const HELD = ["paths", "depends_on", "state"];

// The priority that moves a plan one row up or down in the dashboard's order: a number,
// null to remove it, undefined when the plan cannot move that way. plans: [{ key, priority }].
export function planPriority(plans, key, dir) {
  const i = plans.findIndex((p) => p.key === key);
  const other = plans[i + dir];
  if (i < 0 || !other) return undefined;
  if (other.priority !== null) return other.priority + dir;
  if (dir > 0) return plans[i].priority === null ? undefined : null;
  const set = plans.filter((p) => p.priority !== null).map((p) => p.priority);
  return set.length ? Math.max(...set) + 1 : 50;
}

function setItem(state, id, change) {
  const rec = getRecord(state, id);
  const held = Object.keys(change).filter((k) => HELD.includes(k));
  if (rec.fm.state === "claimed" && held.length) throw new Refused(`${id} is claimed by ${rec.fm.claimed_by}; its ${held.join(", ")} cannot change now`);
  const label = Object.entries(change).map(([k, v]) => `${k}=${v ?? ""}`).join(" ");
  return setKeys(state, id, change, label);
}

function whole(text, what) {
  if (!/^-?\d+$/.test(text)) throw new UsageError(`${what} ${text || "is empty"}: use a whole number`);
  return text;
}

// One console action as one store commit, each through the function its command uses.
// Returns the line to show.
export function applyAction(store, actor, action) {
  const { type, id } = action;
  if (type === "move") {
    const r = store.write((state) => movePlan(state, id, action.verb, action.note || undefined, actor));
    return `${id} ${r.state}`;
  }
  if (type === "after") {
    const r = store.write((state) => editAfter(state, id, action.verb, action.ref));
    return `${id} is after ${r.after.join(", ") || "nothing"}`;
  }
  if (type === "draft") {
    const title = action.title.trim();
    if (!title) throw new UsageError("a draft needs a title");
    return `${store.write((state) => draftPlan(state, title)).id} is a new draft`;
  }
  if (type === "priority") {
    const value = action.value === null ? undefined : whole(String(action.value).trim(), "priority");
    store.write((state) => setItem(state, id, { priority: value }));
    return value === undefined ? `${id} has no priority now` : `${id} priority ${value}`;
  }
  if (type === "tier") {
    const tier = action.value.trim();
    store.write((state) => setItem(state, id, { tier: tier || undefined }));
    return tier ? `${id} tier ${tier}` : `${id} has no tier now`;
  }
  if (type === "set") {
    store.write((state) => setItem(state, id, action.change));
    return `updated ${id}`;
  }
  throw new UsageError(`unknown action ${type}`);
}
