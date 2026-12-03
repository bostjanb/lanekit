import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { globRegex, howToSet, parseChains } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { expandCommand } from "./shell.mjs";

const DIGITS = /^\d+$/;
const DOTTED = /^\d+(\.\d+)*$/;

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The order of two unit keys: digits as numbers, digits and dots segment by segment, anything
// else as strings. Keys that order the same (`028` and `28`) fall back to the string order.
export function compareKeys(a, b) {
  if (DIGITS.test(a) && DIGITS.test(b)) return cmp(BigInt(a), BigInt(b)) || cmp(a, b);
  if (DOTTED.test(a) && DOTTED.test(b)) {
    const x = a.split(".").map(BigInt);
    const y = b.split(".").map(BigInt);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return cmp(x[i], y[i]);
    return cmp(x.length, y.length) || cmp(a, b);
  }
  return cmp(a, b);
}

export function requireMigrations(project) {
  if (!project.migrations) throw new UsageError(`the project has no migration chains: ${howToSet(project, "migrations", "'{\"chains\": [...]}'")}`);
  return project.migrations;
}

// The files of the working tree of a checkout, tracked or not ignored, as paths from its root,
// each once: during a merge or rebase conflict ls-files lists an unmerged path once per stage.
export function worktreeFiles(cwd) {
  const listed = git(["ls-files", "-z", "-co", "--exclude-standard"], { cwd }).split("\0");
  return [...new Set(listed)].filter((f) => f !== "" && fs.existsSync(path.join(cwd, f)));
}

// The files under `dirs` at a ref; none for a ref that names no tree (a tag of a blob).
function treeFiles(cwd, ref, dirs) {
  return gitTry(["ls-tree", "-r", "-z", "--name-only", ref, "--", ...dirs], { cwd }).stdout.split("\0").filter(Boolean);
}

// The chains of chainsCommand, run in the checkout; its stdout is a JSON list.
function commandChains(project, cwd, laneName) {
  const line = expandCommand(project.migrations.chainsCommand, laneName, project.landBranch);
  const r = spawnSync("sh", ["-c", line], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Refused(`migrations.chainsCommand failed (exit ${r.status}): ${line}\n${(r.stderr || r.stdout).trim()}`);
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch (e) {
    throw new Refused(`migrations.chainsCommand printed no JSON list: ${e.message}`);
  }
  return parseChains("migrations.chainsCommand", "output", json, ["name", "dir", "group", "ledgers"]);
}

// The chains of the settings in apply order, with every `*` of a dir resolved against `files`:
// one chain per matched folder, in path order. Two chains on one folder, or one inside another,
// and two chains of one name, are errors.
export function resolveChains(project, cwd, files, laneName = null) {
  const m = requireMigrations(project);
  const listed = m.chainsCommand === null ? m.chains : commandChains(project, cwd, laneName);
  const chains = [];
  for (const c of listed) {
    if (!c.dir.includes("*")) {
      chains.push({ ...c, pattern: c.dir });
      continue;
    }
    const re = new RegExp(`^${c.dir.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("([^/]+)")}/`);
    const found = new Map();
    for (const f of files) {
      const hit = re.exec(f);
      if (hit) found.set(hit[0].slice(0, -1), hit.slice(1));
    }
    for (const [dir, segments] of [...found].sort(([a], [b]) => cmp(a, b))) {
      chains.push({ ...c, name: c.name.replace(/\{(\d+)\}/g, (_, n) => segments[n - 1]), dir, pattern: c.dir });
    }
  }
  for (const [i, a] of chains.entries()) {
    for (const b of chains.slice(i + 1)) {
      if (a.name === b.name) throw new UsageError(`migrations: two chains are named ${a.name} (${a.dir} and ${b.dir})`);
      if (a.dir === b.dir) throw new UsageError(`migrations: chains ${a.name} and ${b.name} are both ${a.dir}: one chain per directory`);
      const [outer, inner] = a.dir.length < b.dir.length ? [a, b] : [b, a];
      if (inner.dir.startsWith(`${outer.dir}/`)) throw new UsageError(`migrations: chain ${inner.name} (${inner.dir}) is inside chain ${outer.name} (${outer.dir})`);
    }
  }
  return chains;
}

const HEAD_BYTES = 65536;

function headLines(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8").split("\n", 20);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The ledgers, units and ordinary files of one chain among `files`. A unit is the files whose
// path from the chain's dir matches the units regex, grouped by its capture (the key) and
// ordered by key; a ledger is never a unit. `head(path)` gives the first lines of a file, for
// the keep marker.
export function chainUnits(m, chain, files, head) {
  const prefix = `${chain.dir}/`;
  const ledgerRes = chain.ledgers.map((l) => globRegex(path.posix.normalize(path.posix.join(chain.dir, l))));
  const ledgers = files.filter((f) => ledgerRes.some((re) => re.test(f))).sort();
  const unitsRe = new RegExp(chain.units ?? m.units);
  const byKey = new Map();
  const other = [];
  for (const f of files) {
    if (!f.startsWith(prefix) || ledgers.includes(f)) continue;
    const key = unitsRe.exec(f.slice(prefix.length))?.[1];
    if (key === undefined || key === "") other.push(f);
    else if (byKey.has(key)) byKey.get(key).push(f);
    else byKey.set(key, [f]);
  }
  const keepRe = m.keep.paths === null ? null : new RegExp(m.keep.paths);
  const kept = (f) => keepRe?.test(f) || head(f).some((line) => line.includes(m.keep.marker));
  const units = [...byKey]
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([key, unitFiles]) => ({ key, files: unitFiles.sort(), kept: unitFiles.some(kept) }));
  return { name: chain.name, dir: chain.dir, group: chain.group, pattern: chain.pattern, ledgers, units, other: other.sort() };
}

const shortRef = (ref) => (ref.startsWith("refs/tags/") ? `tag:${ref.slice(10)}` : ref.replace(/^refs\/remotes\//, ""));

// The protected refs as last fetched: origin/<base branch> always, then each ref that an entry
// of migrations.protect matches (a branch glob of origin, or tag:<glob>).
export function protectedRefs(project, cwd) {
  const m = requireMigrations(project);
  const refs = gitTry(["for-each-ref", "--format=%(refname)", "refs/remotes/origin", "refs/tags"], { cwd }).stdout.split("\n").filter((r) => r && r !== "refs/remotes/origin/HEAD");
  const out = [];
  const base = project.integrationBranch ? `refs/remotes/origin/${project.integrationBranch}` : null;
  if (base && refs.includes(base)) out.push(base);
  for (const p of m.protect) {
    const [prefix, glob] = p.startsWith("tag:") ? ["refs/tags/", p.slice(4)] : ["refs/remotes/origin/", p];
    const re = globRegex(glob);
    for (const r of refs) if (r.startsWith(prefix) && re.test(r.slice(prefix.length)) && !out.includes(r)) out.push(r);
  }
  return { refs: out, base };
}

// The migration chains of a checkout's working tree (SPEC 7.4): each chain with its ledgers and
// units in order, every unit marked kept, protected (`on`: the protected refs that hold one of
// its files) or new (on no protected ref). `newFiles` are the files of a unit on no protected
// ref; a protected unit with some is colliding: the checkout added a unit under a key that a
// protected ref already uses.
export function migrationsModel(project, cwd, laneName = null) {
  const m = requireMigrations(project);
  const files = worktreeFiles(cwd);
  const resolved = resolveChains(project, cwd, files, laneName);
  const { refs, base } = protectedRefs(project, cwd);
  const warnings = [];
  if (base === null) warnings.push("the base branch is not known: no unit is protected by it");
  else if (!refs.includes(base)) warnings.push(`${shortRef(base)} is not fetched here: no unit is protected by it`);
  for (const c of m.chains ?? []) if (c.dir.includes("*") && !resolved.some((x) => x.pattern === c.dir)) warnings.push(`chain ${c.name}: no folder matches ${c.dir}`);
  const dirs = resolved.map((c) => c.dir);
  const on = new Map();
  for (const ref of refs) {
    if (dirs.length === 0) break;
    for (const f of treeFiles(cwd, ref, dirs)) on.set(f, [...(on.get(f) ?? []), shortRef(ref)]);
  }
  const chains = resolved.map((c) => {
    const chain = chainUnits(m, c, files, (f) => headLines(path.join(cwd, f)));
    for (const u of chain.units) {
      u.on = [...new Set(u.files.flatMap((f) => on.get(f) ?? []))];
      u.newFiles = u.files.filter((f) => !on.has(f));
      u.protected = u.on.length > 0;
      u.new = !u.protected;
      u.collides = u.protected && u.newFiles.length > 0;
    }
    return chain;
  });
  return { refs: refs.map(shortRef), warnings, chains };
}
