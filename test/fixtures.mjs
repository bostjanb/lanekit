import "./tmp.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildState } from "../src/items.mjs";

export const NOW = new Date("2026-06-15T12:00:00.000Z");
export const hoursAgo = (n) => new Date(NOW.getTime() - n * 3600000).toISOString();
export const daysAgo = (n) => hoursAgo(n * 24);

export function rec(id, fm, dir = "items") {
  return { file: `${dir}/${id}.md`, stem: id, dir, fm: { id, created: "2026-06-01", ...fm }, body: "" };
}
const n4 = (n) => `DEMO-${String(n).padStart(4, "0")}`;
const task = (n, fm) => rec(n4(n), { kind: "task", title: `task ${n}`, state: "open", ...fm });
const question = (n, fm) => rec(n4(n), { kind: "question", title: `question ${n}`, state: "open", ...fm });
const plan = (key, fm) => rec(key, { kind: "plan", title: key, state: "active", ...fm }, "plans");

export function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-dash-"));
  const records = [
    plan("alpha", { priority: "1", phases: ["build", "ship"] }),
    plan("beta", { priority: "2" }),
    plan("gamma", {}),
    plan("delta", { state: "done" }),
    task(1, { plan: "alpha", phase: "build", state: "landed", landed_at: daysAgo(1), estimate: "2" }),
    task(2, { plan: "alpha", phase: "build", state: "landed", landed_at: daysAgo(2), estimate: "2" }),
    task(3, { plan: "alpha", phase: "build", state: "landed", landed_at: daysAgo(3) }),
    task(4, { plan: "alpha", phase: "build", state: "claimed", claimed_by: "srv:a", claimed_at: hoursAgo(3), title: "Parse the instrument file and report every row that fails the checksum" }),
    task(5, { plan: "alpha", phase: "ship", state: "claimed", claimed_by: "srv:b", claimed_at: hoursAgo(30), estimate: "3", stacked_on: [n4(10)] }),
    task(6, { plan: "alpha", phase: "ship", estimate: "5" }),
    task(7, { plan: "alpha", phase: "ship", depends_on: [n4(20)] }),
    task(8, { plan: "beta", depends_on: [n4(20)] }),
    task(9, { plan: "beta", waits_on: "client" }),
    task(10, { plan: "gamma", state: "review", claimed_by: "srv:a", claimed_at: hoursAgo(5) }),
    task(11, { plan: "gamma" }),
    task(12, { plan: "delta", state: "landed", landed_at: daysAgo(40) }),
    question(20, { plan: "beta", waits_on: "user", title: "Which vendor do we pick?" }),
  ];
  const state = buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(), problems: [] }, records);
  const ctx = {
    state,
    lane: null,
    actor: "tester",
    machine: { machine: "srv", user: "user", lanes: [] },
    store: { dir },
    home: dir,
    project: { project: "demo", integrationBranch: "main", landBranch: "land", root: dir },
  };
  return ctx;
}
