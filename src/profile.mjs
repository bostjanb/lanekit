import fs from "node:fs";
import path from "node:path";
import { checkWhenIdle, int, number, onlyKeys, parseWhenIdle, plainObject, readObject, stringList } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { NEED, needsRefusal } from "./capabilities.mjs";
import { asList } from "./items.mjs";
import { agentOf } from "./tiers.mjs";

export const PROFILE_DIR = "config/machines";
export const FULL_SET = "full";
const KEYS = ["tiers", "roles", "provides", "lanes", "heavy", "heavySlots", "minFreeMemMb", "env", "set", "bundle", "whenIdle", "keepAwake", "memoryMaxMb", "memoryHighMb", "notify"];

export const profilePath = (machine) => `${PROFILE_DIR}/${machine}.json`;

// A machine name is a file name in the store, so only a plain one has a profile.
export const hasProfileName = (machine) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(machine);

// The profile of one machine, checked against the project's tiers and check sets. A key
// that is absent is null: the machine file or the default applies.
export function parseProfile(file, json, project) {
  const p = plainObject(file, "profile", json);
  for (const key of Object.keys(p)) {
    if (!KEYS.includes(key)) throw new UsageError(`${file}: unknown key "${key}"`);
  }
  const known = agentOf(project).tiers;
  const tiers = p.tiers === undefined ? null : stringList(file, "tiers", p.tiers);
  for (const t of tiers ?? []) {
    if (!known.includes(t)) throw new UsageError(`${file}: "tiers" names ${t}, which is not one of ${known.join(", ")}`);
  }
  const provides = stringList(file, "provides", p.provides);
  for (const w of provides) if (!NEED.test(w)) throw new UsageError(`${file}: "provides" names ${JSON.stringify(w)}, which is not a lowercase word`);
  const env = plainObject(file, "env", p.env);
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string") throw new UsageError(`${file}: "env.${k}" must be a variable name with a string value`);
  }
  const bundle = plainObject(file, "bundle", p.bundle);
  onlyKeys(file, "bundle", bundle, ["after"]);
  const set = p.set ?? FULL_SET;
  if (set !== FULL_SET && !Object.hasOwn(project.sets ?? {}, set)) {
    throw new UsageError(`${file}: "set" is ${JSON.stringify(set)}, which is not ${FULL_SET} or one of the project's sets (${Object.keys(project.sets ?? {}).join(", ") || "none"})`);
  }
  if (p.keepAwake !== undefined && typeof p.keepAwake !== "boolean") throw new UsageError(`${file}: "keepAwake" must be true or false`);
  if (p.notify !== undefined && (typeof p.notify !== "string" || p.notify.trim() === "")) throw new UsageError(`${file}: "notify" must be a command`);
  const memoryMaxMb = int(file, "memoryMaxMb", p.memoryMaxMb, undefined, 0);
  const memoryHighMb = int(file, "memoryHighMb", p.memoryHighMb, undefined, 1);
  if (memoryHighMb !== undefined && memoryMaxMb === 0) throw new UsageError(`${file}: "memoryHighMb" needs a memory limit, and "memoryMaxMb" is 0 (no limit)`);
  if (memoryHighMb !== undefined && memoryMaxMb !== undefined && memoryHighMb > memoryMaxMb) throw new UsageError(`${file}: "memoryHighMb" (${memoryHighMb}) must not be above "memoryMaxMb" (${memoryMaxMb})`);
  const whenIdle = parseWhenIdle(file, p.whenIdle, "whenIdle", 0);
  if (whenIdle !== null && whenIdle.gaps.max > 0) checkWhenIdle(file, whenIdle, project.gaps, agentOf(project), "whenIdle");
  return {
    tiers,
    roles: p.roles === undefined ? null : stringList(file, "roles", p.roles),
    provides,
    lanes: int(file, "lanes", p.lanes, null, 1),
    heavy: p.heavy === undefined ? null : stringList(file, "heavy", p.heavy),
    heavySlots: int(file, "heavySlots", p.heavySlots, 1, 1),
    minFreeMemMb: number(file, "minFreeMemMb", p.minFreeMemMb, null),
    env,
    set,
    bundle: { after: stringList(file, "bundle.after", bundle.after) },
    whenIdle,
    ...(p.keepAwake === undefined ? {} : { keepAwake: p.keepAwake }),
    ...(memoryMaxMb === undefined ? {} : { memoryMaxMb }),
    ...(memoryHighMb === undefined ? {} : { memoryHighMb }),
    ...(p.notify === undefined ? {} : { notify: p.notify }),
  };
}

export function readProfile(storeDir, machine, project) {
  if (!hasProfileName(machine)) return null;
  const file = path.join(storeDir, profilePath(machine));
  return fs.existsSync(file) ? parseProfile(file, readObject(file), project) : null;
}

// The profile of this machine wins over its machine file, and its check set replaces the
// project's gate and precheck. Changes `machine`, `project` and the environment in place.
export function useProfile(machine, project, storeDir, env = process.env) {
  const profile = readProfile(storeDir, machine.machine, project);
  machine.profile = profile;
  project.checkSet = FULL_SET;
  if (profile === null) return null;
  if (profile.lanes !== null) machine.maxActiveLanes = profile.lanes;
  if (profile.heavy !== null) machine.runner.heavy = profile.heavy;
  if (profile.minFreeMemMb !== null) machine.runner.minFreeMemMb = profile.minFreeMemMb;
  Object.assign(env, profile.env);
  if (profile.whenIdle !== null && project.run) project.run = { ...project.run, whenIdle: profile.whenIdle.gaps.max === 0 ? null : profile.whenIdle };
  if (profile.set !== FULL_SET) {
    const set = project.sets[profile.set];
    project.checkSet = profile.set;
    project.gate = set.gate ?? project.gate;
    project.precheck = set.precheck ?? project.precheck;
  }
  return profile;
}

const roleOf = (rec) => rec.fm.role ?? /^[^A-Za-z0-9_-]*([A-Za-z0-9_-]+)\s*@/.exec(asList(rec.fm.stamp).join(" "))?.[1];

// Why this machine does not take the task by itself, null when it does. A task without a
// tier is of unknown strength: only a machine that takes the strongest tier takes it.
export function profileRefusal(config, profile, rec) {
  const needs = needsRefusal(profile, rec);
  if (needs !== null) return needs;
  if (!profile) return null;
  if (profile.tiers !== null) {
    const tier = rec.fm.tier ?? agentOf(config).tiers.at(-1);
    if (!profile.tiers.includes(tier)) return `this machine's profile takes tiers ${profile.tiers.join(", ") || "(none)"}, not ${tier}`;
  }
  const role = roleOf(rec);
  if (profile.roles !== null && role !== undefined && !profile.roles.includes(role)) return `this machine's profile takes roles ${profile.roles.join(", ") || "(none)"}, not ${role}`;
  return null;
}

// Every word that some profile of the store provides. A profile that cannot be read adds nothing.
export function providedByStore(storeDir, project) {
  const dir = path.join(storeDir, PROFILE_DIR);
  const out = new Set();
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    try {
      for (const w of parseProfile(name, readObject(path.join(dir, name)), project).provides) out.add(w);
    } catch {}
  }
  return out;
}

// Every profile of the store that cannot be read, as messages.
export function profileDefects(storeDir, project) {
  const dir = path.join(storeDir, PROFILE_DIR);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    try {
      parseProfile(path.join(PROFILE_DIR, name), readObject(path.join(dir, name)), project);
    } catch (e) {
      out.push(e.message.replace(`${dir}${path.sep}`, `${PROFILE_DIR}/`));
    }
  }
  return out;
}

// A lighter set proves less than the gate, so nothing reaches a branch under it.
export function requireFullSet(project, what) {
  if (project.checkSet && project.checkSet !== FULL_SET) {
    throw new Refused(`this machine's profile runs the ${project.checkSet} set, and ${what} needs the full gate: finish with lk done, and land from a machine whose profile runs the full set`);
  }
}
