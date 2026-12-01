import fs from "node:fs";
import path from "node:path";
import { defaultBranches, forgetProject, loadMachine, loadProject, saveLanes, useStoreConfig } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { appendSection, recordText, updated } from "../items.mjs";
import { parseDoc, planDoc } from "../plandoc.mjs";
import { hasProfileName, profilePath, useProfile } from "../profile.mjs";
import { createStore } from "../store.mjs";
import { run as init } from "./init.mjs";
import { run as laneCreate } from "./lane-create.mjs";

export const meta = {
  usage: "lk demo [<dir>] [--remove]",
  summary: "Make a throwaway workspace with a local store, a sample plan of a dozen tasks in every state and two lanes of a sample repository; --remove deletes it",
  mode: "none",
  noProject: true,
  options: { remove: { type: "boolean" } },
};

const NAME = "demo";
const HOUR = 3600000;
const SAMPLE = new URL("../demo/", import.meta.url);
const DEFAULT_DIR = "lanekit-demo";
export const DEMO_MARK = ".demo";

const registered = (machine) => machine.projects.find((p) => p.name === NAME);

function sampleRepo(work, remote) {
  git(["init", "--quiet", "-b", "main", "--bare", remote]);
  const seed = path.join(work, "seed");
  fs.cpSync(new URL("sample/", SAMPLE), seed, { recursive: true });
  const at = { cwd: seed };
  git(["init", "--quiet", "-b", "main"], at);
  git(["add", "-A"], at);
  git(["-c", "user.name=lanekit demo", "-c", "user.email=demo@example.invalid", "commit", "--quiet", "-m", "A tiny sample project"], at);
  git(["push", "--quiet", remote, "main"], at);
  fs.rmSync(seed, { recursive: true, force: true });
}

// The sample plan's items in the states of a plan in flight; times are relative to now.
function putInFlight(store, machine) {
  const now = Date.now();
  const ago = (h) => new Date(now - h * HOUR).toISOString();
  const actor = (lane) => `${machine.machine}:${lane}`;
  const states = {
    "parse-args": { state: "landed", claimed_by: actor("a"), claimed_at: ago(100), landed_at: ago(96) },
    "greet-core": { state: "landed", claimed_by: actor("b"), claimed_at: ago(76), landed_at: ago(70) },
    "name-file": { state: "landed", claimed_by: actor("a"), claimed_at: ago(30), landed_at: ago(24) },
    "old-api": { state: "dropped" },
    "shout-flag": { state: "review", claimed_by: actor("b"), claimed_at: ago(8), review_at: ago(3) },
    locale: { state: "claimed", claimed_by: actor("a"), claimed_at: ago(1) },
    colour: { state: "needs-input", claimed_by: actor("b"), claimed_at: ago(5), waits_on: "user", options: ["yes=Colour by default", "no=Plain by default"], recommended: "no", question: "Should the greeting be coloured by default?" },
  };
  store.write((state) => {
    const writes = {};
    const plan = state.byId.get("greeter");
    writes[plan.file] = recordText(updated(plan, { state: "active" }));
    // Lane a holds a task, so a machine that init sized for one task could not start one in lane b.
    if (hasProfileName(machine.machine)) writes[profilePath(machine.machine)] = `${JSON.stringify({ lanes: 2 }, null, 2)}\n`;
    for (const rec of state.records) {
      const { question, ...change } = states[rec.fm.handle] ?? {};
      if (!states[rec.fm.handle]) continue;
      writes[rec.file] = recordText(updated(rec, change, question ? appendSection(rec.body, "Question", question) : rec.body));
    }
    return { writes, message: "demo: the sample plan in flight", result: null };
  });
}

function remove(ctx, dir) {
  const entry = registered(ctx.machine);
  const target = dir ?? (entry ? path.dirname(path.resolve(entry.path)) : null);
  if (target === null) throw new Refused("no demo is set up on this machine");
  if (!fs.existsSync(path.join(target, DEMO_MARK))) throw new Refused(`${target} is not a demo workspace`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.rmSync(path.join(ctx.home, "stores", NAME), { recursive: true, force: true });
  const kept = ctx.machine.fileLanes.filter((l) => l.project !== NAME);
  if (kept.length !== ctx.machine.fileLanes.length) saveLanes(kept);
  forgetProject(NAME);
  return { text: `removed the demo at ${target}`, json: { removed: target } };
}

export async function run(ctx) {
  if (ctx.positionals.length > 1) throw new UsageError("usage: lk demo [<dir>] [--remove]");
  const [given] = ctx.positionals;
  if (ctx.values.remove) return remove(ctx, given === undefined ? null : path.resolve(given));
  const workspace = path.resolve(given ?? DEFAULT_DIR);
  const entry = registered(ctx.machine);
  if (entry) throw new Refused(`a demo is already set up at ${path.dirname(path.resolve(entry.path))}: lk demo --remove first`);
  if (fs.existsSync(workspace) && fs.readdirSync(workspace).length) throw new Refused(`${workspace} is not empty`);
  const work = path.join(workspace, DEMO_MARK);
  fs.mkdirSync(work, { recursive: true });
  const remote = path.join(work, "sample.git");
  sampleRepo(work, remote);

  const made = await init({ ...ctx, values: { yes: true, repo: remote, workspace, project: NAME, prefix: "DEMO", store: path.join(work, "store.git"), base: "main" }, positionals: [] });
  const project = loadProject(workspace, workspace);
  const store = createStore(project, ctx.home);
  useStoreConfig(project, store.dir);
  const machine = loadMachine();
  useProfile(machine, project, store.dir);
  defaultBranches(project, [made.json.path]);
  laneCreate({ project, machine: loadMachine(), values: {}, positionals: ["b"] });

  const { issues, doc } = parseDoc(fs.readFileSync(new URL("plan.md", SAMPLE), "utf8"), "plan.md");
  if (issues.length) throw new Error(`the sample plan is broken: ${issues.join("; ")}`);
  store.write((state) => {
    const r = planDoc(state, doc);
    if (r.issues.length) throw new Error(`the sample plan is broken: ${r.issues.join("; ")}`);
    return { writes: r.writes, message: r.message, result: null };
  });
  putInFlight(store, machine);

  const lines = [
    `made the demo at ${workspace}: a sample plan of ${doc.entries.length} items and the lanes a and b of a tiny repository`,
    `try: cd ${workspace} && lk, then lk ui and lk plan show greeter; lk start in lane ${path.join(workspace, "lanes", "b")} takes the next task`,
    `when you are done: lk demo --remove ${workspace}`,
  ];
  return { text: lines.join("\n"), json: { workspace, project: NAME, plan: "greeter", items: doc.entries.length } };
}
