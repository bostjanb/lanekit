import fs from "node:fs";
import path from "node:path";
import { expandHome, machineFile, oldWorkspaceFile, readObject, workspaceFile } from "../config.mjs";
import { stateFile } from "../machine-state.mjs";
import { brokenStacks, CLAIM_STALE_HOURS, gapClosures, holders, legacyStamps, longSummaries, REVIEW_STALE_HOURS, staleReviews, SUMMARY_LIMIT, waitingWithoutBlockers } from "../hygiene.mjs";
import { missingBranches } from "../hints.mjs";
import { findDefects } from "../items.mjs";
import { ownCheckout } from "../lanes.mjs";
import { resolveTargets } from "../merged.mjs";
import { profileDefects } from "../profile.mjs";
import { collisions, handEdit } from "../workspace.mjs";
import { checkout } from "./reconcile.mjs";

export const meta = {
  usage: "lk check",
  summary: "Validate the whole store; warn about stale claims and reviews",
  mode: "read",
  lenient: true,
  options: {},
};

export function warnings(state, now = new Date()) {
  const out = [];
  for (const h of holders(state, now).filter((x) => x.stale)) {
    out.push(`claim older than ${CLAIM_STALE_HOURS}h: ${h.id} (${h.actor})`);
  }
  for (const h of staleReviews(state, now)) out.push(`review older than ${REVIEW_STALE_HOURS}h: ${h.id} (${h.actor})`);
  for (const r of waitingWithoutBlockers(state)) out.push(`${r.stem} has all dependencies resolved but still waits on ${r.fm.waits_on}`);
  for (const s of brokenStacks(state)) out.push(`${s.id} is stacked on ${s.base}, which was ${s.why}`);
  out.push(...legacyStamps(state), ...gapClosures(state));
  for (const s of longSummaries(state)) out.push(`${s.id} has a summary of ${s.length} characters (over ${SUMMARY_LIMIT}): keep the first sentence and move the rest to lk note`);
  return out;
}

// What the settings and the remote say: a branch that origin lacks (from the refs of the
// last fetch), names that cannot both exist, a lanekit.json that is no longer read, and
// store settings changed by hand.
export function settingsWarnings(ctx) {
  const { project, store } = ctx;
  const out = [];
  const { landBranch, integrationBranch } = project;
  try {
    const { missing } = resolveTargets(checkout(ctx), [landBranch, integrationBranch]);
    for (const m of missingBranches(project, missing)) out.push(`${m.key} ${m.branch} is not on origin`);
  } catch {
    // without a checkout of the project there is no remote to ask
  }
  for (const [a, b] of collisions([landBranch, integrationBranch, project.store.branch])) {
    out.push(`the branch names ${a} and ${b} cannot both exist in one repository: git keeps ${b} in a folder named ${a}`);
  }
  out.push(...workspaceFileWarnings(project, ctx.machine), ...machineFileWarnings(ctx.home));
  if (project.source === "store") {
    if (project.fileKind === "settings" && project.file !== workspaceFile(project.workspace ?? "")) out.push(`${project.file} is no longer read, the store holds the settings: remove it`);
    const subject = handEdit(store.dir);
    if (subject !== null) out.push(`config/project.json was last changed by "${subject}", not by lk config set`);
  }
  return out;
}

// What the machine file holds that lk keeps elsewhere now (SPEC 10.1).
export function machineFileWarnings(home) {
  const file = machineFile();
  if (!fs.existsSync(file)) return [];
  const json = readObject(file);
  const out = [];
  if (json.projects !== undefined) out.push(`${file}: "projects" is no longer needed, lk keeps the workspaces of this machine in ${stateFile(home)}: remove it`);
  if (Array.isArray(json.lanes) && json.lanes.length === 0) out.push(`${file}: "lanes" is empty and no longer needed: remove it`);
  return out;
}

// The old workspace file, and a workspace lanekit.json that still holds the settings.
function workspaceFileWarnings(project, machine) {
  if (!project.workspace) return [];
  const out = [];
  const listed = machine.fileLanes.filter((l) => l.project === project.project).map((l) => l.name);
  if (listed.length && project.fileKind !== "settings") out.push(`${machineFile()} lists lane${listed.length === 1 ? "" : "s"} ${listed.join(", ")} of this project: lk workspace sync moves ${listed.length === 1 ? "it" : "them"} to ${workspaceFile(project.workspace)}`);
  const file = workspaceFile(project.workspace);
  const old = oldWorkspaceFile(project.workspace);
  if (project.fileKind === "old") out.push(`${old} is the old workspace file: lk workspace sync converts it to ${file}`);
  else if (fs.existsSync(old)) out.push(`${old} is no longer read, ${file} is the workspace file: remove it`);
  if (project.source === "store" && project.fileKind === "settings" && project.file === file) {
    out.push(`${file} holds project settings that are no longer read, the store holds them: lk config migrate leaves only the project name and the store in it`);
  }
  return out;
}

const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// A clone lane with a Compose file whose project name nothing sets: Compose then names the
// containers, networks and volumes after the folder.
export function composeWarnings(ctx) {
  const { project, machine } = ctx;
  const setup = project.lane.setup.join("\n");
  const out = [];
  for (const l of machine.lanes.filter((x) => x.project === project.project)) {
    const dir = expandHome(l.path);
    if (ownCheckout(l)) continue;
    const file = COMPOSE_FILES.find((f) => fs.existsSync(path.join(dir, f)));
    if (!file || /^name:/m.test(readText(path.join(dir, file)))) continue;
    if ([setup, readText(path.join(dir, ".env"))].some((t) => t.includes("COMPOSE_PROJECT_NAME"))) continue;
    out.push(`lane ${l.name} is a clone with ${file} and nothing sets COMPOSE_PROJECT_NAME, so Compose names its containers, networks and volumes after the folder ${path.basename(dir)}: set it in lane.setup or in the lane's .env`);
  }
  return out;
}

export function run(ctx) {
  const defects = [...findDefects(ctx.state).map((d) => d.msg), ...profileDefects(ctx.store.dir, ctx.project)];
  const warn = [...warnings(ctx.state), ...settingsWarnings(ctx), ...composeWarnings(ctx)];
  const lines = defects.length ? [...defects, `${defects.length} defect(s)`] : ["ok"];
  return {
    text: [...lines, ...warn.map((w) => `warning: ${w}`)].join("\n"),
    json: { ok: defects.length === 0, defects, warnings: warn },
    exit: defects.length ? 1 : 0,
  };
}
