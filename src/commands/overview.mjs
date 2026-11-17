import { claimedTasks } from "../lanes.mjs";
import { run as inbox } from "./inbox.mjs";

export const meta = { mode: "read", options: {} };

const SHOWN = 10;

export function run(ctx) {
  const { state, lane, actor, machine } = ctx;
  const claimed = lane ? (claimedTasks(state, (by) => by === actor)[0] ?? null) : null;
  const laneLine = lane
    ? `lane ${lane.name} (${lane.kind ?? "dev"})  ${claimed ? `${claimed.stem} ${claimed.fm.title}` : "no claimed item"}`
    : "not inside a lane";
  const plans = state.records
    .filter((r) => r.fm.kind === "plan")
    .sort((a, b) => a.stem.localeCompare(b.stem))
    .map((p) => {
      const items = state.records.filter((r) => r.fm.kind !== "plan" && r.fm.plan === p.stem);
      const n = (s) => items.filter((r) => r.fm.state === s).length;
      return { plan: p.stem, state: p.fm.state, open: n("open"), claimed: n("claimed"), review: n("review") };
    });
  const mail = inbox({ state, values: { who: machine.user } });
  const lines = [laneLine];
  for (const p of plans) lines.push(`${p.plan} [${p.state}] open=${p.open} claimed=${p.claimed} review=${p.review}`);
  lines.push(`inbox for ${machine.user}: ${mail.json.length}`);
  if (mail.json.length) lines.push(...mail.text.split("\n").slice(0, SHOWN));
  return {
    text: lines.join("\n"),
    json: { lane: lane ? { name: lane.name, kind: lane.kind ?? "dev", item: claimed?.stem ?? null } : null, plans, inbox: { total: mail.json.length, items: mail.json.slice(0, SHOWN) } },
  };
}
