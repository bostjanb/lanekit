import { pausedNow, readControl } from "../control.mjs";
import { readJournal, runFiles } from "../journal.mjs";
import { gitTry } from "../git.mjs";
import { claimedTasks } from "../lanes.mjs";
import { run as inbox } from "./inbox.mjs";

export const meta = {
  usage: "lk",
  summary: "Current lane, plans, run state and your inbox",
  mode: "read",
  options: {},
};

const SHOWN = 10;

export function run(ctx) {
  const { state, lane, actor, machine, store, home, project } = ctx;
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
  const control = readControl(store.dir, machine.machine);
  const paused = pausedNow(control) ? control : null;
  const runs = machine.lanes
    .filter((l) => l.project === project.project)
    .map((l) => ({ name: l.name, journal: readJournal(runFiles(home, project.project, l.name).journal) }))
    .filter((r) => r.journal)
    .map((r) => ({ lane: r.name, id: r.journal.id, phase: r.journal.phase }));
  const { integrationBranch, landBranch } = project;
  let ahead = null;
  if (landBranch && integrationBranch && landBranch !== integrationBranch) {
    const r = gitTry(["rev-list", "--count", `origin/${integrationBranch}..origin/${landBranch}`], { cwd: lane ? lane.path : project.root });
    ahead = r.code === 0 ? Number(r.stdout.trim()) : null;
  }
  const mail = inbox({ state, values: { who: machine.user } });
  const lines = [laneLine];
  if (paused) lines.push(`paused ${paused.pausedUntil ? `until ${paused.pausedUntil}` : "until resumed"}: ${paused.reason}`);
  if (ahead !== null) lines.push(`${landBranch} is ${ahead} commit(s) ahead of ${integrationBranch}`);
  for (const r of runs) lines.push(`run ${r.lane}: ${r.phase} ${r.id}`);
  for (const p of plans) lines.push(`${p.plan} [${p.state}] open=${p.open} claimed=${p.claimed} review=${p.review}`);
  lines.push(`inbox for ${machine.user}: ${mail.json.length}`);
  if (mail.json.length) lines.push(...mail.text.split("\n").slice(0, SHOWN));
  return {
    text: lines.join("\n"),
    json: { paused, landAhead: ahead, runs, lane: lane ? { name: lane.name, kind: lane.kind ?? "dev", item: claimed?.stem ?? null } : null, plans, inbox: { total: mail.json.length, items: mail.json.slice(0, SHOWN) } },
  };
}
