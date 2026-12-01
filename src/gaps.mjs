import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GAP_LIMIT_KEYS, GAP_SECTIONS, checkoutOf, real, registerSource } from "./config.mjs";
import { UsageError } from "./errors.mjs";
import { FrontmatterError, parse, serialise } from "./frontmatter.mjs";
import { gitTry } from "./git.mjs";
import { asList, gapIdPattern, overlaps } from "./items.mjs";

export const SECTIONS = GAP_SECTIONS;
export const PLACEHOLDER = "TODO:";
export const TREND_DAYS = 14;
const LIMIT_KEY = Object.fromEntries(SECTIONS.map((name, i) => [name, GAP_LIMIT_KEYS[i]]));
const KEYS = ["id", "sev", "surface", "verified", "closed"];
const DAY = 86400000;
const FRONT_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):/;

export function requireGaps(project) {
  if (!project.gaps) {
    throw new UsageError('this project has no gap register: set it with lk config set gaps \'{"dir":"docs/gaps","prefix":"GAP"}\'');
  }
  return project;
}

export const isTag = (t) => t.includes(":") && !t.includes("/");
export const isGlob = (t) => t.includes("*");

const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const flat = (s) => s.replace(/\s+/g, " ").trim();
const chars = (s) => [...s].length;

export function firstSentence(text) {
  const clean = flat(text).replaceAll("**", "");
  const m = /[.!?](?=\s|$)/.exec(clean);
  return m ? clean.slice(0, m.index + 1) : clean;
}

function frontLines(lines) {
  const at = {};
  for (let i = 1; i < lines.length && lines[i] !== "---"; i++) {
    const m = FRONT_KEY.exec(lines[i]);
    if (m && !Object.hasOwn(at, m[1])) at[m[1]] = i + 1;
  }
  return at;
}

export function parseGap(text, rel) {
  const { fm, body } = parse(text, rel);
  const all = text.split("\n");
  const rest = body.split("\n");
  const offset = all.length - rest.length;
  const issues = [];
  const sections = {};
  let current = null;
  rest.forEach((raw, i) => {
    const line = offset + i + 1;
    const m = current?.name === "Detail" ? null : /^## (.*?)\s*$/.exec(raw);
    if (m) {
      const name = m[1];
      const known = SECTIONS.includes(name);
      if (!known) issues.push({ line, msg: `unknown section "## ${name}"` });
      else if (sections[name]) issues.push({ line, msg: `section "${name}" appears twice` });
      current = { name, line, lines: [] };
      if (known && !sections[name]) sections[name] = current;
      return;
    }
    if (current === null) {
      if (raw.trim() !== "") issues.push({ line, msg: "text before the first ## section" });
      return;
    }
    current.lines.push(raw);
  });
  for (const s of Object.values(sections)) {
    s.text = s.name === "Detail" ? s.lines.join("\n").replace(/^\n+|\n+$/g, "") : flat(s.lines.join("\n"));
  }
  return { fm, sections, issues, keyLine: frontLines(all) };
}

function gapFrom(config, text, rel, stem, status) {
  const gap = { id: stem, number: Number(/-(\d+)$/.exec(stem)?.[1] ?? 0), status, rel, text, issues: [] };
  try {
    Object.assign(gap, parseGap(text, rel));
  } catch (e) {
    if (!(e instanceof FrontmatterError)) throw e;
    gap.unreadable = true;
    const [, line, msg] = /^.*?:(\d+): (.*)$/s.exec(e.message) ?? [null, 1, e.message];
    gap.issues.push({ line: Number(line), msg });
    gap.fm = {};
    gap.sections = {};
    gap.keyLine = {};
  }
  gap.sev = typeof gap.fm.sev === "string" ? gap.fm.sev : null;
  gap.surface = asList(gap.fm.surface);
  gap.verified = typeof gap.fm.verified === "string" ? gap.fm.verified : null;
  gap.sentence = firstSentence(gap.sections.Gap?.text ?? "");
  gap.safe = gap.sections["Safe to do anyway"]?.text ?? "";
  return gap;
}

function loadGap(config, cwd, file, status) {
  const rel = path.relative(cwd, file).split(path.sep).join("/");
  return { ...gapFrom(config, fs.readFileSync(file, "utf8"), rel, path.basename(file, ".md"), status), file };
}

// The checkout the register is written in: the current lane or the main checkout.
function writeCheckout(config) {
  if (!checkoutOf(config)) throw new UsageError("the gap register is written in a checkout, and this workspace has no main checkout: run this inside a lane");
  return checkoutOf(config);
}

export function gapsDir(config) {
  return path.resolve(writeCheckout(config), config.gaps.dir);
}

// A source (registerSource) to read the register from, or the refusal of `what` when there is none.
export function requireSource(config, source, what) {
  if (source.cwd !== null) return source;
  const ref = config.landBranch ? `origin/${config.landBranch}` : "origin/<landBranch>";
  throw new UsageError(`${what} reads the gap register in a checkout: this workspace has no main checkout and no lane has ${ref}; run it inside a lane`);
}

const posixDir = (config) => path.posix.normalize(config.gaps.dir.split(path.sep).join("/")).replace(/^\.\/|\/+$/g, "");

// The files of the register as { name, rel, load }, from the working tree of source.cwd or,
// with source.ref, from the tree of that ref (git ls-tree and one git cat-file --batch; nothing
// is checked out). `only` keeps the files of that name.
function registerEntries(config, { cwd, ref }, closed, only = null) {
  const parts = closed ? [["", "open"], ["closed", "closed"]] : [["", "open"]];
  const out = [];
  if (cwd === null) return out;
  const wanted = (name) => only === null || name === only;
  if (ref === null) {
    for (const [sub, status] of parts) {
      const dir = path.join(path.resolve(cwd, config.gaps.dir), sub);
      let names = [];
      try {
        names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && wanted(d.name)).map((d) => d.name).sort();
      } catch {}
      for (const name of names) {
        const file = path.join(dir, name);
        out.push({ name, status, rel: path.relative(cwd, file).split(path.sep).join("/"), load: () => loadGap(config, cwd, file, status) });
      }
    }
    return out;
  }
  const blobs = [];
  for (const [sub, status] of parts) {
    const dir = `${posixDir(config)}${sub ? `/${sub}` : ""}`;
    const r = gitTry(["ls-tree", "-z", ref, `${dir}/`], { cwd });
    if (r.code !== 0) continue;
    for (const line of r.stdout.split("\0").filter(Boolean)) {
      const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(line);
      if (m && wanted(path.posix.basename(m[2]))) blobs.push({ sha: m[1], rel: m[2], name: path.posix.basename(m[2]), status });
    }
  }
  const texts = catBlobs(cwd, [...new Set(blobs.map((b) => b.sha))]);
  for (const b of blobs.sort((x, y) => x.status.localeCompare(y.status) || x.name.localeCompare(y.name))) {
    out.push({ name: b.name, status: b.status, rel: b.rel, load: () => gapFrom(config, texts.get(b.sha) ?? "", b.rel, b.name.slice(0, -3), b.status) });
  }
  return out;
}

// sha -> text of each blob, read with one git process.
function catBlobs(cwd, shas) {
  const texts = new Map();
  if (!shas.length) return texts;
  const buf = execFileSync("git", ["cat-file", "--batch"], { cwd, input: `${shas.join("\n")}\n`, maxBuffer: 1 << 30 });
  let at = 0;
  while (at < buf.length) {
    const eol = buf.indexOf(10, at);
    if (eol < 0) break;
    const [sha, type, size] = buf.toString("utf8", at, eol).split(" ");
    if (type === "missing") {
      at = eol + 1;
      continue;
    }
    const start = eol + 1;
    texts.set(sha, buf.toString("utf8", start, start + Number(size)));
    at = start + Number(size) + 1;
  }
  return texts;
}

// The register from `source` (registerSource): by default the working tree of the checkout.
export function readRegister(config, { closed = true, source = registerSource(config) } = {}) {
  const pattern = gapIdPattern(config.gaps.prefix);
  const gaps = [];
  const stray = [];
  for (const e of registerEntries(config, source, closed)) {
    const md = e.name.endsWith(".md");
    if (md && pattern.test(e.name.slice(0, -3))) gaps.push(e.load());
    else if (config.gaps.strictFiles ? !config.gaps.allow.includes(e.name) : md && e.name.toLowerCase() !== "readme.md") stray.push(e.rel);
  }
  return { gaps, stray };
}

// The gap file of `id` in the working tree of the checkout, to edit. `read` (lk gap show)
// falls back to origin/<landBranch> of a lane when there is no checkout; the gap then has no `file`.
export function findGap(config, id, { read = false } = {}) {
  if (!gapIdPattern(config.gaps.prefix).test(id)) throw new UsageError(`${id} is not a gap id (${config.gaps.prefix}-<number>)`);
  const source = read ? requireSource(config, registerSource(config), "lk gap show") : { cwd: writeCheckout(config), ref: null };
  const found = registerEntries(config, source, true, `${id}.md`)[0];
  if (!found) throw new UsageError(`unknown gap ${id}`);
  return found.load();
}

export function severityRank(config, sev) {
  const i = config.gaps.severities.indexOf(sev);
  return i < 0 ? config.gaps.severities.length : i;
}

export function sortGaps(config, gaps) {
  return [...gaps].sort((a, b) => Number(a.status === "closed") - Number(b.status === "closed") || severityRank(config, a.sev) - severityRank(config, b.sev) || a.number - b.number || a.id.localeCompare(b.id));
}

export function isStale(config, gap, now = new Date()) {
  return gap.status === "open" && isDate(gap.verified) && (now.getTime() - Date.parse(gap.verified)) / DAY > config.gaps.staleDays;
}

function globRe(glob) {
  return new RegExp(`^${[...glob].map((c) => (c === "*" ? ".*" : c.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`);
}

export function surfaceMatches(token, query) {
  if (isTag(query)) return isTag(token) && token.startsWith(query);
  if (isGlob(token)) {
    const literal = token.slice(0, token.indexOf("*"));
    const dir = literal.slice(0, Math.max(0, literal.lastIndexOf("/")));
    return globRe(token).test(query) || (dir !== "" && (dir === query || dir.startsWith(`${query}/`)));
  }
  return overlaps(token, query);
}

export function gapMatches(gap, queries) {
  return queries.length === 0 || gap.surface.some((t) => queries.some((q) => surfaceMatches(t, q)));
}

// A path argument as a path of the repository: relative to `cwd` inside the checkout; without
// one (a workspace root), relative to the top of the repository already.
export function queryPath(config, cwd, p) {
  if (isTag(p)) return p;
  const rel = checkoutOf(config) ? path.relative(real(checkoutOf(config)), path.resolve(real(cwd), p)) : path.normalize(p).replace(/^\.$/, "");
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new UsageError(`${p} is outside the project`);
  return rel.split(path.sep).join("/");
}

const isPath = (t) => !isTag(t) && !isGlob(t);

function ignoredPaths(config, cwd, tokens) {
  const paths = [...new Set(tokens.filter((t) => isPath(t) && !/\s/.test(t)))];
  if (!config.gaps.surfaceNotIgnored || paths.length === 0) return { paths: new Set(), failed: null };
  const r = gitTry(["-c", "core.quotePath=false", "check-ignore", "--", ...paths], { cwd });
  if (r.code > 1) return { paths: new Set(), failed: r.stderr.trim().split("\n")[0] };
  return { paths: new Set(r.stdout.split("\n").filter(Boolean)), failed: null };
}

function surfaceTokens(gaps) {
  return gaps.filter((g) => g.status === "open" && Array.isArray(g.fm?.surface)).flatMap((g) => g.fm.surface);
}

// Whether a surface path exists: in the working tree, or with source.ref in the tree of that ref
// (one git cat-file --batch-check).
function existing({ cwd, ref }, tokens) {
  if (ref === null) return (t) => fs.existsSync(path.resolve(cwd, t));
  const paths = [...new Set(tokens.filter((t) => isPath(t) && !/\s/.test(t)))];
  if (!paths.length) return () => false;
  const lines = execFileSync("git", ["cat-file", "--batch-check"], { cwd, input: `${paths.map((p) => `${ref}:${p.replace(/\/+$/, "")}`).join("\n")}\n`, encoding: "utf8" }).split("\n");
  const found = new Set(paths.filter((p, i) => !/ missing$/.test(lines[i] ?? " missing")));
  return (t) => found.has(t);
}

function validate(config, gap, now, ignored, exists) {
  const issues = [];
  const err = (line, msg) => issues.push({ level: "error", line, msg });
  const warn = (line, msg) => issues.push({ level: "warning", line, msg });
  const { fm, sections, keyLine } = gap;
  const at = (k) => keyLine[k] ?? 1;
  const open = gap.status === "open";
  const g = config.gaps;
  for (const k of Object.keys(fm)) if (!KEYS.includes(k)) err(at(k), `unknown key ${k}`);
  for (const [k, v] of Object.entries(fm)) if (k !== "surface" && Array.isArray(v)) err(at(k), `${k} must be a single value`);
  const digits = /-(\d+)$/.exec(gap.id)?.[1] ?? "";
  if (g.idMinDigits !== null && digits.length < g.idMinDigits) err(at("id"), `${gap.id} has ${digits.length} digit(s); gaps.idMinDigits is ${g.idMinDigits}`);
  if (!Object.hasOwn(fm, "id")) err(1, "missing key id");
  else if (fm.id !== gap.id) err(at("id"), `id ${fm.id} does not match the file name ${gap.id}.md`);
  const required = open ? ["sev", "surface", "verified"] : ["closed"];
  for (const k of required) if (!Object.hasOwn(fm, k)) err(1, `missing key ${k}`);
  if (open && Object.hasOwn(fm, "closed")) err(at("closed"), "an open gap has closed:; move the file to closed/");
  if (open && sections["What proved it"]) err(sections["What proved it"].line, 'an open gap has a "What proved it" section; move the file to closed/');
  if (Object.hasOwn(fm, "sev") && !Array.isArray(fm.sev) && !g.severities.includes(fm.sev)) {
    err(at("sev"), `severity ${fm.sev} is not one of ${g.severities.join(", ")}`);
  }
  for (const k of ["verified", "closed"]) {
    if (!Object.hasOwn(fm, k) || Array.isArray(fm[k])) continue;
    if (!isDate(fm[k])) err(at(k), `${k} ${fm[k]} is not a YYYY-MM-DD date`);
    else if (Date.parse(fm[k]) > now.getTime()) err(at(k), `${k} ${fm[k]} is in the future`);
  }
  if (Object.hasOwn(fm, "surface")) {
    if (!Array.isArray(fm.surface)) err(at("surface"), "surface must be a list [a, b]");
    else if (fm.surface.length === 0) err(at("surface"), "surface needs at least one path");
    for (const t of Array.isArray(fm.surface) ? fm.surface : []) {
      if (/\s/.test(t)) err(at("surface"), `surface token "${t}" contains a space; separate tokens with commas`);
      else if (isTag(t)) {
        if (g.tags && !g.tags.includes(t)) err(at("surface"), `unknown surface tag ${t}`);
      } else if (open && !isGlob(t)) {
        if (!exists(t)) (g.surfaceMustExist ? err : warn)(at("surface"), `surface path ${t} does not exist`);
        if (ignored.paths.has(t)) err(at("surface"), `surface path ${t} is ignored by git, so CI cannot see it`);
      }
    }
  }
  for (const name of open ? ["Gap", "Safe to do anyway", "Closed by"] : ["Gap"]) {
    if (!sections[name]) err(1, `missing section ## ${name}`);
  }
  if (!open) for (const name of missingForClosed(config, sections)) if (name !== "Gap") err(1, `missing section ## ${name} (gaps.closedRequires)`);
  for (const s of Object.values(sections)) {
    if (s.text === "") err(s.line, `empty section ## ${s.name}`);
    else if (s.text.startsWith(PLACEHOLDER)) warn(s.line, `section ## ${s.name} still has the ${PLACEHOLDER} placeholder`);
    const limit = g.limits[LIMIT_KEY[s.name]];
    if (limit !== undefined && chars(s.text) > limit) err(s.line, `section ## ${s.name} is ${chars(s.text)} characters (limit ${limit})`);
  }
  if (isStale(config, gap, now)) {
    warn(at("verified"), `not re-verified in ${Math.floor((now.getTime() - Date.parse(gap.verified)) / DAY)} days (limit ${g.staleDays})`);
  }
  return issues;
}

export function missingForClosed(config, sections) {
  return config.gaps.closedRequires.filter((name) => !sections[name]);
}

const checkFailed = (ignored) => (ignored.failed === null ? [] : [{ level: "error", line: 1, msg: `gaps.surfaceNotIgnored: git check-ignore failed: ${ignored.failed}` }]);

export function checkGapText(config, text, rel, id, now = new Date()) {
  const gap = gapFrom(config, text, rel, id, "open");
  if (gap.unreadable) return gap.issues.map((i) => ({ level: "error", ...i }));
  const source = { cwd: writeCheckout(config), ref: null };
  const tokens = surfaceTokens([gap]);
  const ignored = ignoredPaths(config, source.cwd, tokens);
  return [...gap.issues.map((i) => ({ level: "error", ...i })), ...checkFailed(ignored), ...validate(config, gap, now, ignored, existing(source, tokens))];
}

export function checkRegister(config, now = new Date(), source = registerSource(config)) {
  const { gaps, stray } = readRegister(config, { source });
  const issues = [];
  const tokens = surfaceTokens(gaps);
  const ignored = ignoredPaths(config, source.cwd, tokens);
  const exists = existing(source, tokens);
  for (const i of checkFailed(ignored)) issues.push({ ...i, file: config.gaps.dir });
  for (const rel of stray) issues.push({ level: "error", file: rel, line: 1, msg: `not a ${config.gaps.prefix}-<number>.md gap file` });
  const byNumber = new Map();
  for (const gap of gaps) {
    for (const i of gap.issues) issues.push({ level: "error", file: gap.rel, ...i });
    if (!gap.unreadable) for (const i of validate(config, gap, now, ignored, exists)) issues.push({ file: gap.rel, ...i });
    byNumber.set(gap.number, [...(byNumber.get(gap.number) ?? []), gap]);
  }
  for (const same of byNumber.values()) {
    if (same.length < 2) continue;
    for (const gap of same.slice(1)) {
      const first = same[0];
      const both = gap.status !== first.status ? `${gap.id} is both open and closed` : `duplicate id ${gap.id}`;
      issues.push({ level: "error", file: gap.rel, line: 1, msg: `${both} (also ${first.rel})` });
    }
  }
  return {
    open: gaps.filter((g) => g.status === "open").length,
    closed: gaps.filter((g) => g.status === "closed").length,
    issues,
  };
}

export function trend(config, now = new Date(), { cwd, ref } = registerSource(config)) {
  if (cwd === null) return null;
  if (gitTry(["rev-parse", "--is-shallow-repository"], { cwd }).stdout.trim() !== "false") return null;
  const dir = posixDir(config);
  const since = new Date(now.getTime() - TREND_DAYS * DAY).toISOString();
  const r = gitTry(["log", ...(ref === null ? [] : [ref]), `--since=${since}`, "--diff-filter=A", "--name-only", "--no-renames", "--format=", "--relative", "--", dir], { cwd });
  if (r.code !== 0) return null;
  const pattern = gapIdPattern(config.gaps.prefix);
  const opened = new Set();
  const closed = new Set();
  for (const name of r.stdout.split("\n")) {
    if (!name.startsWith(`${dir}/`) || !name.endsWith(".md")) continue;
    const rest = name.slice(dir.length + 1);
    if (rest.startsWith("closed/")) {
      const stem = rest.slice(7, -3);
      if (pattern.test(stem)) closed.add(stem);
    } else if (pattern.test(rest.slice(0, -3))) opened.add(rest.slice(0, -3));
  }
  return { days: TREND_DAYS, opened: opened.size, closed: closed.size };
}

export function gapSummary(config, now = new Date()) {
  const source = registerSource(config, { fetched: true });
  const { gaps } = readRegister(config, { closed: false, source });
  const readable = gaps.filter((g) => !g.unreadable);
  const bySeverity = Object.fromEntries(config.gaps.severities.map((s) => [s, 0]));
  for (const g of readable) bySeverity[g.sev] = (bySeverity[g.sev] ?? 0) + 1;
  return {
    open: readable.length,
    bySeverity,
    blocking: sortGaps(config, readable.filter((g) => config.gaps.blocking.includes(g.sev))).map((g) => ({ id: g.id, sentence: g.sentence, surface: g.surface })),
    notReverified: readable.filter((g) => isStale(config, g, now)).length,
    unreadable: gaps.length - readable.length,
    trend: trend(config, now, source),
  };
}

export function blockingCount(config) {
  const { gaps } = readRegister(config, { closed: false, source: registerSource(config, { fetched: true }) });
  return gaps.filter((g) => config.gaps.blocking.includes(g.sev)).length;
}

export function stillOpen(state, ids) {
  return ids.filter((id) => state.gaps.get(id) === "open");
}

export function newGapText(fm, sections) {
  return serialise(fm, sections.map(([name, text]) => `\n## ${name}\n\n${text}\n`).join(""));
}

export function closedText(text, date, note) {
  const lines = text.split("\n");
  lines.splice(lines.indexOf("---", 1), 0, `closed: ${date}`);
  if (note !== undefined) {
    const at = lines.findIndex((l, i) => i > 0 && /^## Detail\s*$/.test(l));
    const block = ["## What proved it", "", note, ""];
    if (at >= 0) lines.splice(at, 0, ...block);
    else {
      while (lines.length && lines.at(-1) === "") lines.pop();
      lines.push("", ...block.slice(0, -1), "");
    }
  }
  return lines.join("\n");
}

export function verifiedText(text, date) {
  const lines = text.split("\n");
  const end = lines.indexOf("---", 1);
  const at = lines.findIndex((l, i) => i > 0 && i < end && /^verified:/.test(l));
  if (at >= 0) lines[at] = `verified: ${date}`;
  else lines.splice(end, 0, `verified: ${date}`);
  return lines.join("\n");
}
