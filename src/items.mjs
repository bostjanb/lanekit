import fs from "node:fs";
import path from "node:path";
import { registerSource } from "./config.mjs";
import { FrontmatterError, parse, serialise } from "./frontmatter.mjs";
import { UsageError } from "./errors.mjs";
import { gitTry } from "./git.mjs";
import { optionDefects } from "./options.mjs";
import { PRECHECK_VALUE } from "./precheck.mjs";
import { agentOf } from "./tiers.mjs";

export const STATES = {
  task: ["open", "claimed", "needs-input", "review", "landed", "dropped"],
  question: ["open", "answered", "dropped"],
  plan: ["draft", "proposed", "active", "paused", "waiting", "done", "dropped"],
};
// `waiting` is the old name of `paused` and is still read, so an old store keeps loading.
export const PLAN_HOLDS = ["draft", "paused", "waiting", "done", "dropped"];
const RESOLVED = { task: "landed", question: "answered", plan: "done" };
const COMMON = ["id", "kind", "title", "state", "waits_on", "created", "depends_on", "summary", "internal"];
const KEYS = {
  task: [
    ...COMMON,
    "handle",
    "plan",
    "phase",
    "lane",
    "stamp",
    "role",
    "tier",
    "effort",
    "paths",
    "needs",
    "closes",
    "exit",
    "priority",
    "claimed_by",
    "claimed_at",
    "estimate",
    "review_at",
    "landed_at",
    "result_red",
    "precheck",
    "agent_runs",
    "agent_turns",
    "agent_cost",
    "agent_cost_unit",
    "agent_tier",
    "stacked_on",
    "options",
    "recommended",
    "answer_option",
  ],
  question: [...COMMON, "handle", "plan", "phase", "answered_at", "options", "recommended", "answer_option"],
  plan: [...COMMON, "phases", "after", "exit", "priority"],
};
export const ORDER = [
  "id",
  "kind",
  "title",
  "handle",
  "state",
  "plan",
  "phase",
  "phases",
  "after",
  "depends_on",
  "waits_on",
  "options",
  "recommended",
  "lane",
  "stamp",
  "role",
  "tier",
  "effort",
  "paths",
  "needs",
  "closes",
  "exit",
  "priority",
  "estimate",
  "summary",
  "internal",
  "created",
];
const ALL_KEYS = new Set([...ORDER, "claimed_by", "claimed_at", "review_at", "landed_at", "answered_at", "answer_option", "stacked_on", "result_red", "precheck", "agent_runs", "agent_turns", "agent_cost", "agent_cost_unit", "agent_tier"]);
export const LIST_KEYS = ["phases", "after", "depends_on", "paths", "needs", "closes", "stacked_on", "options"];
const REQUIRED = ["id", "kind", "title", "state", "created"];
export const NEED = /^[a-z0-9][a-z0-9_-]*$/;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function asList(v) {
  if (Array.isArray(v)) return v;
  return v === undefined || v === "" ? [] : [v];
}

export function splitList(s) {
  return s === undefined ? undefined : s.split(",").map((x) => x.trim()).filter(Boolean);
}

export function numberOf(id) {
  const m = /-(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function pad(n) {
  return String(n).padStart(4, "0");
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

// The .md file names directly in `dir` of the tree of `ref`.
function listTree(cwd, ref, dir) {
  const r = gitTry(["ls-tree", "-z", ref, `${dir.replace(/\/+$/, "")}/`], { cwd });
  if (r.code !== 0) return [];
  return r.stdout.split("\0").map((line) => /^\d+ blob [0-9a-f]+\t(.*)$/s.exec(line)?.[1]).filter((p) => p?.endsWith(".md")).map((p) => path.posix.basename(p)).sort();
}

export function gapIdPattern(prefix) {
  return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`);
}

export function orderedFm(values) {
  const fm = {};
  for (const k of ORDER) if (values[k] !== undefined) fm[k] = values[k];
  return fm;
}

export function readGaps(config) {
  const map = new Map();
  const problems = [];
  if (!config.gaps) return { map, problems };
  const { cwd, ref } = registerSource(config);
  if (cwd === null) return { map, problems };
  const pattern = gapIdPattern(config.gaps.prefix);
  for (const [sub, status] of [
    ["", "open"],
    ["closed", "closed"],
  ]) {
    for (const name of ref === null ? listDir(path.join(path.resolve(cwd, config.gaps.dir), sub)) : listTree(cwd, ref, path.posix.join(config.gaps.dir.split(path.sep).join("/"), sub))) {
      if (pattern.test(name.slice(0, -3))) map.set(name.slice(0, -3), status);
    }
  }
  return { map, problems };
}

export function buildState(base, records) {
  return { ...base, records, byId: new Map(records.map((r) => [r.stem, r])) };
}

export function loadState(dir, config) {
  const records = [];
  const problems = [];
  for (const sub of ["items", "plans"]) {
    for (const name of listDir(path.join(dir, sub))) {
      const file = `${sub}/${name}`;
      try {
        const { fm, body } = parse(fs.readFileSync(path.join(dir, file), "utf8"), file);
        records.push({ file, stem: name.slice(0, -3), dir: sub, fm, body });
      } catch (e) {
        if (!(e instanceof FrontmatterError)) throw e;
        problems.push({ file, msg: e.message });
      }
    }
  }
  let counters = {};
  const counterFile = path.join(dir, "counters.json");
  if (fs.existsSync(counterFile)) {
    try {
      counters = JSON.parse(fs.readFileSync(counterFile, "utf8"));
      if (counters === null || typeof counters !== "object" || Array.isArray(counters)) {
        throw new Error("must be a JSON object");
      }
    } catch (e) {
      counters = {};
      problems.push({ file: "counters.json", msg: `counters.json: ${e.message}` });
    }
  } else if (!fs.existsSync(path.join(dir, "items"))) {
    throw new UsageError("store is not initialised: run lk store init");
  }
  const gaps = readGaps(config);
  return buildState({ config, counters, gaps: gaps.map, problems: [...problems, ...gaps.problems] }, records);
}

export function requireClean(state) {
  if (state.problems.length) {
    throw new UsageError(state.problems.map((p) => p.msg).join("\n"));
  }
  return state;
}

export function withRecords(state, records) {
  const files = new Map(state.records.map((r) => [r.file, r]));
  for (const r of records) files.set(r.file, r);
  return buildState(state, [...files.values()]);
}

export function isResolved(state, id) {
  const r = state.byId.get(id);
  if (r) return RESOLVED[r.fm.kind] === r.fm.state;
  return state.gaps.get(id) === "closed";
}

// What is wrong with one entry of a plan's `after`: <plan>, <plan>:<phase> or <id> (SPEC 3).
export function afterDefect(state, key, ref) {
  const [id, phase, ...rest] = ref.split(":");
  const rec = state.byId.get(id);
  if (rest.length || phase === "") return "is not <plan>, <plan>:<phase> or <id>";
  if (!rec) return "unknown id";
  if (phase !== undefined && rec.fm.kind !== "plan") return `${id} is not a plan`;
  if (phase !== undefined && !asList(rec.fm.phases).includes(phase)) return `plan ${id} has no phase ${phase}`;
  if (id === key || (rec.fm.kind !== "plan" && rec.fm.plan === key)) return "is the plan itself";
  return null;
}

export function isKnown(state, id) {
  return state.byId.has(id) || state.gaps.has(id);
}

export function recordText(rec) {
  return serialise(rec.fm, rec.body);
}

export function highest(state, prefix) {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  const ids = [
    ...state.records.filter((r) => r.dir === "items").map((r) => r.stem),
    ...state.gaps.keys(),
  ];
  for (const id of ids) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

export function allocate(state, prefix, n) {
  const base = Math.max(Number(state.counters[prefix] ?? 0), highest(state, prefix));
  const ids = Array.from({ length: n }, (_, i) => `${prefix}-${pad(base + i + 1)}`);
  return { ids, counters: { ...state.counters, [prefix]: base + n } };
}

export function countersText(counters) {
  return `${JSON.stringify(counters, null, 2)}\n`;
}

export function overlaps(a, b) {
  const x = a.replace(/\/+$/, "");
  const y = b.replace(/\/+$/, "");
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export function pathsOverlap(as, bs) {
  return asList(as).some((a) => asList(bs).some((b) => overlaps(a, b)));
}

// Marks the defect of a task path that covers the whole gaps directory (SPEC 2.2).
const COVERS_GAPS = "covers-gaps";

export function findDefects(state) {
  const defects = [];
  const add = (files, msg, kind) => defects.push({ files, msg, kind });
  for (const p of state.problems) add([p.file], `malformed: ${p.msg}`);
  const prefix = state.config.idPrefix;
  const seen = new Map();
  for (const rec of state.records) {
    const { fm, file, stem } = rec;
    const at = (msg) => add([file], `${file}: ${msg}`);
    const ids = seen.get(fm.id) ?? [];
    ids.push(file);
    seen.set(fm.id, ids);
    for (const k of REQUIRED) if (!Object.hasOwn(fm, k)) at(`missing key ${k}`);
    const kind = fm.kind;
    if (Object.hasOwn(fm, "kind") && !STATES[kind]) {
      at(`invalid kind ${kind}`);
      continue;
    }
    if (kind && (rec.dir === "plans") !== (kind === "plan")) at(`kind ${kind} does not belong in ${rec.dir}/`);
    for (const k of Object.keys(fm)) {
      if (!ALL_KEYS.has(k)) at(`unknown key ${k}`);
      else if (kind && !KEYS[kind].includes(k)) at(`key ${k} is not valid for ${kind}`);
    }
    if (Object.hasOwn(fm, "id") && fm.id !== stem) at(`id ${fm.id} does not match file name`);
    if (kind === "plan") {
      if (!SLUG.test(stem)) at(`plan id ${stem} is not a lowercase slug`);
    } else if (!new RegExp(`^${prefix}-\\d{4,}$`).test(stem)) {
      at(`id ${stem} does not match ${prefix}-NNNN`);
    }
    if (Object.hasOwn(fm, "title") && (typeof fm.title !== "string" || fm.title === "")) at("title is empty");
    if (fm.handle !== undefined && !SLUG.test(String(fm.handle))) at(`handle ${fm.handle} is not a lowercase slug`);
    if (kind && Object.hasOwn(fm, "state") && !STATES[kind].includes(fm.state)) {
      at(`state ${fm.state} is not valid for ${kind}`);
    }
    for (const [k, v] of Object.entries(fm)) {
      if (LIST_KEYS.includes(k)) {
        if (!Array.isArray(v)) at(`${k} must be a list`);
      } else if (Array.isArray(v)) at(`${k} must be a single value`);
    }
    if (typeof fm.created === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(fm.created)) {
      at(`created ${fm.created} is not an ISO date`);
    }
    if (fm.lane !== undefined && !["dev", "server", "any"].includes(fm.lane)) at(`lane ${fm.lane} is not dev, server or any`);
    if (fm.priority !== undefined && !/^-?\d+$/.test(String(fm.priority))) at(`priority ${fm.priority} is not an integer`);
    if (fm.estimate !== undefined && !(/^\d+(\.\d+)?$/.test(String(fm.estimate)) && Number(fm.estimate) > 0)) {
      at(`estimate ${fm.estimate} is not a positive number`);
    }
    if (fm.internal !== undefined && !["true", "false"].includes(fm.internal)) at(`internal ${fm.internal} is not true or false`);
    const agent = agentOf(state.config);
    if (fm.role !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(fm.role))) at(`role ${fm.role} is not a single word`);
    for (const n of asList(fm.needs)) if (!NEED.test(String(n))) at(`needs ${n} is not a lowercase word`);
    if (fm.tier !== undefined && !agent.tiers.includes(fm.tier)) at(`tier ${fm.tier} is not one of ${agent.tiers.join(", ")}`);
    if (fm.effort !== undefined && !agent.efforts.includes(fm.effort)) at(`effort ${fm.effort} is not one of ${agent.efforts.join(", ")}`);
    if (fm.precheck !== undefined && !PRECHECK_VALUE.test(String(fm.precheck))) at(`precheck ${fm.precheck} is not "passed <ISO time> <commit>"`);
    if (fm.agent_runs !== undefined && !(/^\d+$/.test(String(fm.agent_runs)) && Number(fm.agent_runs) > 0)) at(`agent_runs ${fm.agent_runs} is not a positive integer`);
    if (fm.agent_turns !== undefined && !/^\d+$/.test(String(fm.agent_turns))) at(`agent_turns ${fm.agent_turns} is not a non-negative integer`);
    if (fm.agent_cost !== undefined && !/^\d+(\.\d+)?$/.test(String(fm.agent_cost))) at(`agent_cost ${fm.agent_cost} is not a non-negative number`);
    for (const k of ["agent_cost_unit", "agent_tier"]) if (fm[k] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(fm[k]))) at(`${k} ${fm[k]} is not a single word`);
    if (fm.result_red !== undefined && fm.result_red !== "true") at(`result_red ${fm.result_red} is not true`);
    for (const msg of optionDefects(fm)) at(msg);
    for (const k of ["claimed_at", "review_at", "landed_at", "answered_at"]) {
      if (fm[k] !== undefined && !isDateTime(fm[k])) at(`${k} ${fm[k]} is not an ISO date-time`);
    }
    if (fm.plan !== undefined) {
      const plan = state.byId.get(fm.plan);
      if (!plan || plan.fm.kind !== "plan") at(`unknown plan ${fm.plan}`);
      else if (fm.phase !== undefined) {
        const phases = asList(plan.fm.phases);
        if (phases.length && !phases.includes(fm.phase)) at(`phase ${fm.phase} is not in plan ${fm.plan}`);
      }
    }
    for (const dep of asList(fm.depends_on)) {
      if (!isKnown(state, dep)) at(`depends_on unknown id ${dep}`);
    }
    for (const ref of asList(fm.after)) {
      const defect = afterDefect(state, stem, String(ref));
      if (defect) at(`after ${ref}: ${defect}`);
    }
    if (kind && STATES[kind] && !isResolved(state, stem) && fm.state !== "dropped") {
      for (const dep of asList(fm.depends_on)) {
        if (state.byId.get(dep)?.fm.state === "dropped") at(`depends on dropped ${dep}`);
      }
    }
    if (kind === "task" && fm.state === "claimed" && !fm.claimed_by) at("claimed task has no claimed_by");
    if (kind === "task" && state.config.gaps && !["landed", "dropped"].includes(fm.state)) {
      const gapsDirectory = state.config.gaps.dir.replace(/^\.\//, "").replace(/\/+$/, "");
      for (const p of asList(fm.paths)) {
        const q = p.replace(/^\.\//, "").replace(/\/+$/, "");
        if (q === "" || q === "." || gapsDirectory === q || gapsDirectory.startsWith(`${q}/`)) add([file], `${file}: path ${p} covers the whole gaps directory ${gapsDirectory}: name the gap files the task changes`, COVERS_GAPS);
      }
    }
  }
  for (const [id, files] of seen) {
    if (files.length > 1) add(files, `duplicate id ${id}: ${files.join(", ")}`);
  }
  const handles = new Map();
  for (const rec of state.records) {
    if (rec.fm.handle === undefined || rec.fm.plan === undefined) continue;
    const at = `${rec.fm.plan}/${rec.fm.handle}`;
    handles.set(at, [...(handles.get(at) ?? []), rec.file]);
  }
  for (const [at, files] of handles) {
    if (files.length > 1) add(files, `handle ${at.split("/")[1]} is used twice in plan ${at.split("/")[0]}: ${files.join(", ")}`);
  }
  for (const cycle of findCycles(state)) {
    add(cycle.slice(0, -1).map((id) => state.byId.get(id).file), `dependency cycle: ${cycle.join(" -> ")}`);
  }
  const active = state.records.filter(
    (r) => r.fm.kind === "task" && ["claimed", "review"].includes(r.fm.state),
  );
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      const stacked = asList(a.fm.stacked_on).includes(b.stem) || asList(b.fm.stacked_on).includes(a.stem);
      if (!stacked && pathsOverlap(a.fm.paths, b.fm.paths)) {
        add([a.file, b.file], `tasks ${a.stem} and ${b.stem} have overlapping paths`);
      }
    }
  }
  const prefixes = new Set();
  for (const id of [...state.records.filter((r) => r.dir === "items").map((r) => r.stem), ...state.gaps.keys()]) {
    const m = /^(.+)-\d+$/.exec(id);
    if (m) prefixes.add(m[1]);
  }
  for (const p of prefixes) {
    const top = highest(state, p);
    const c = state.counters[p];
    if (c === undefined) add(["counters.json"], `counter ${p} is missing but the highest allocated number is ${top}`);
    else if (!Number.isInteger(c) || c < top) {
      add(["counters.json"], `counter ${p} is ${c} but the highest allocated number is ${top}`);
    }
  }
  return defects;
}

function isDateTime(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && Number.isFinite(Date.parse(v));
}

function findCycles(state) {
  const cycles = [];
  const colour = new Map();
  const path = [];
  const visit = (id) => {
    colour.set(id, 1);
    path.push(id);
    for (const dep of asList(state.byId.get(id).fm.depends_on)) {
      if (!state.byId.has(dep)) continue;
      if (colour.get(dep) === 1) cycles.push([...path.slice(path.indexOf(dep)), dep]);
      else if (!colour.has(dep)) visit(dep);
    }
    path.pop();
    colour.set(id, 2);
  };
  for (const id of state.byId.keys()) if (!colour.has(id)) visit(id);
  return cycles;
}

export function ensureValid(state, records) {
  const touched = new Set(records.map((r) => r.file));
  // A task that already had such a path keeps working until its paths change: lk check reports it.
  const samePaths = (file) => {
    const before = state.records.find((r) => r.file === file);
    const after = records.find((r) => r.file === file);
    return before !== undefined && JSON.stringify(asList(before.fm.paths)) === JSON.stringify(asList(after.fm.paths));
  };
  const bad = findDefects(withRecords(state, records)).filter((d) => d.files.some((f) => touched.has(f)) && !(d.kind === COVERS_GAPS && samePaths(d.files[0])));
  if (bad.length) throw new UsageError(bad.map((d) => d.msg).join("\n"));
}

const ENTRY_FIELDS = new Set([
  "kind",
  "state",
  "title",
  "id",
  "plan",
  "phase",
  "phases",
  "depends_on",
  "waits_on",
  "options",
  "recommended",
  "lane",
  "stamp",
  "role",
  "tier",
  "effort",
  "paths",
  "needs",
  "closes",
  "exit",
  "priority",
  "estimate",
  "summary",
  "internal",
  "body",
  "ref",
]);
const INITIAL = { task: "open", question: "open", plan: "proposed" };

function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function buildEntries(state, entries) {
  const prefix = state.config.idPrefix;
  const refs = new Map();
  const ids = [];
  const start = Math.max(Number(state.counters[prefix] ?? 0), highest(state, prefix));
  let next = start;
  entries.forEach((e, i) => {
    const where = entries.length > 1 ? `entry ${i + 1}: ` : "";
    for (const k of Object.keys(e)) {
      if (!ENTRY_FIELDS.has(k)) throw new UsageError(`${where}unknown field ${k}`);
    }
    if (!INITIAL[e.kind]) throw new UsageError(`${where}kind must be task, question or plan`);
    if (typeof e.title !== "string" || e.title.trim() === "") throw new UsageError(`${where}title is required`);
    let id;
    if (e.kind === "plan") {
      id = e.id ?? slugify(e.title);
      if (id === "") throw new UsageError(`${where}cannot derive a plan id from the title`);
      if (state.byId.has(id) || ids.includes(id)) throw new UsageError(`${where}${id} already exists`);
    } else {
      if (e.id !== undefined) throw new UsageError(`${where}--id is only for plans`);
      id = `${prefix}-${pad(++next)}`;
    }
    ids.push(id);
    if (e.ref !== undefined) {
      if (refs.has(e.ref)) throw new UsageError(`${where}duplicate ref ${e.ref}`);
      refs.set(e.ref, id);
    }
  });
  const sub = (v) => refs.get(v) ?? v;
  const created = today();
  const records = entries.map((e, i) => {
    const id = ids[i];
    const values = {
      id,
      kind: e.kind,
      title: e.title,
      state: e.state ?? INITIAL[e.kind],
      plan: e.plan === undefined ? undefined : sub(e.plan),
      phase: e.phase,
      phases: nonEmpty(asList(e.phases)),
      depends_on: nonEmpty(asList(e.depends_on).map(sub)),
      waits_on: e.waits_on,
      options: nonEmpty(asList(e.options)),
      recommended: e.recommended,
      lane: e.lane,
      stamp: e.stamp,
      role: e.role,
      tier: e.tier,
      effort: e.effort,
      paths: nonEmpty(asList(e.paths)),
      needs: nonEmpty(asList(e.needs)),
      closes: nonEmpty(asList(e.closes)),
      exit: e.exit,
      priority: e.priority === undefined ? undefined : String(e.priority),
      estimate: e.estimate === undefined ? undefined : String(e.estimate),
      summary: e.summary,
      internal: e.internal === undefined ? undefined : String(e.internal),
      created,
    };
    const fm = orderedFm(values);
    const dir = e.kind === "plan" ? "plans" : "items";
    const body = e.body ? `\n${e.body}\n` : "";
    return { file: `${dir}/${id}.md`, stem: id, dir, fm, body };
  });
  ensureValid(state, records);
  const counters = next > start ? { ...state.counters, [prefix]: next } : state.counters;
  return { records, counters, refs: Object.fromEntries(refs) };
}

function nonEmpty(list) {
  return list.length ? list : undefined;
}

function withoutRuns(body) {
  const m = /^## Runs[ \t]*$/m.exec(body);
  return m ? [body.slice(0, m.index), body.slice(m.index)] : [body, ""];
}

function endWithNewline(s) {
  return s === "" || s.endsWith("\n") ? s : `${s}\n`;
}

export function appendSection(body, heading, text) {
  const [main, runs] = withoutRuns(body);
  const trimmed = main.trimEnd();
  const base = trimmed === "" ? "" : `${trimmed}\n`;
  const block = `${base}${base ? "\n" : ""}## ${heading}\n\n${text}\n`;
  return runs ? `${block}\n${runs}` : block;
}

export function replaceSection(body, heading, text) {
  const m = new RegExp(`^## ${heading}[ \\t]*$`, "m").exec(body);
  if (!m) return appendSection(body, heading, text);
  const from = m.index + m[0].length;
  const next = /^## /m.exec(body.slice(from));
  const after = next ? body.slice(from + next.index) : "";
  return `${body.slice(0, m.index)}## ${heading}\n\n${text}\n${after ? `\n${after}` : ""}`;
}

export function appendRun(body, line) {
  return appendLine(body, "Runs", line);
}

// A dated line at the end of the ## Log section, which is created before ## Runs.
export function appendLog(body, line) {
  return appendLine(body, "Log", line);
}

// The lines of ## Log, as written.
export function logLines(body) {
  const m = /^## Log[ \t]*$/m.exec(body ?? "");
  if (!m) return [];
  const rest = body.slice(m.index + m[0].length);
  const next = /^## /m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).split("\n").map((l) => l.trim()).filter(Boolean);
}

// `body` with the ## Log of `old` kept, unless `body` has a log of its own.
export function keepLog(body, old) {
  if (/^## Log[ \t]*$/m.test(body)) return body;
  return logLines(old).reduce((b, line) => appendLog(b, line), body);
}

// The text of the last line of ## Log, without its list marker; null when there is none.
export function lastLogLine(body) {
  const lines = logLines(body);
  return lines.length ? lines[lines.length - 1].replace(/^- /, "") : null;
}

function appendLine(body, heading, line) {
  const m = new RegExp(`^## ${heading}[ \\t]*$`, "m").exec(body);
  if (!m) {
    if (heading !== "Runs") return appendSection(body, heading, line);
    const base = endWithNewline(body);
    return `${base}${base ? "\n" : ""}## Runs\n\n${line}\n`;
  }
  const from = m.index + m[0].length;
  const next = /^## /m.exec(body.slice(from));
  const end = next ? from + next.index : body.length;
  const before = body.slice(0, end).replace(/\s*$/, "");
  const rest = body.slice(end);
  const sep = before.endsWith(m[0]) ? "\n\n" : "\n";
  return `${before}${sep}${line}\n${rest ? `\n${rest}` : ""}`;
}

export function dependentIds(state, id) {
  const reverse = new Map();
  for (const r of state.records) {
    for (const dep of asList(r.fm.depends_on)) {
      if (!reverse.has(dep)) reverse.set(dep, []);
      reverse.get(dep).push(r.stem);
    }
  }
  const seen = new Set();
  const order = [];
  const queue = [id];
  while (queue.length) {
    for (const d of [...(reverse.get(queue.shift()) ?? [])].sort()) {
      if (!seen.has(d) && d !== id) {
        seen.add(d);
        order.push(d);
        queue.push(d);
      }
    }
  }
  return order;
}

export function dependents(state, id) {
  return dependentIds(state, id).length;
}

export function getRecord(state, id, kind) {
  const rec = state.byId.get(id);
  if (!rec) throw new UsageError(`unknown id ${id}`);
  if (kind && rec.fm.kind !== kind) throw new UsageError(`${id} is a ${rec.fm.kind}, not a ${kind}`);
  return rec;
}

const RESOLVED_STAMP = { task: [["review", "review_at"], ["landed", "landed_at"]], question: [["answered", "answered_at"]] };

export function updated(rec, change, body = rec.body) {
  const fm = { ...rec.fm };
  for (const [resolved, stamp] of RESOLVED_STAMP[rec.fm.kind] ?? []) {
    if (change.state === resolved && rec.fm.state !== resolved && !Object.hasOwn(change, stamp)) fm[stamp] = new Date().toISOString();
  }
  for (const [k, v] of Object.entries(change)) {
    if (v === undefined) delete fm[k];
    else fm[k] = v;
  }
  return { ...rec, fm, body };
}

export function oneId(ctx, usage) {
  const [id, ...extra] = ctx.positionals;
  if (!id || extra.length) throw new UsageError(`usage: ${usage}`);
  return id;
}

export function saveOne(state, rec, message, result) {
  ensureValid(state, [rec]);
  return { writes: { [rec.file]: recordText(rec) }, message, result };
}
