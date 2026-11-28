import { FrontmatterError, formatLine, parse, parseLine, serialise } from "./frontmatter.mjs";
import { NEED } from "./capabilities.mjs";
import { sharedSerialPath } from "./eligibility.mjs";
import { normaliseOption } from "./options.mjs";
import { agentOf } from "./tiers.mjs";
import { allocate, asList, findDefects, getRecord, keepLog, numberOf, orderedFm, pathsOverlap, recordText, today, updated, withRecords } from "./items.mjs";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HEADER = /^([a-z0-9]+(?:-[a-z0-9]+)*)(?: = (\S+))?$/;
const DOC_KEYS = ["key", "title", "summary", "priority", "phases", "exit", "internal"];
const FIELDS = {
  task: ["title", "phase", "depends", "waits_on", "lane", "stamp", "role", "tier", "effort", "paths", "needs", "closes", "exit", "estimate", "summary", "internal", "priority"],
  question: ["title", "phase", "depends", "waits_on", "options", "recommended", "summary", "internal"],
};
const ALL_FIELDS = new Set([...FIELDS.task, ...FIELDS.question]);
const LIST_FIELDS = new Set(["depends", "paths", "needs", "closes", "options"]);
const TASK_OWNED = ["title", "plan", "phase", "depends_on", "waits_on", "lane", "stamp", "role", "tier", "effort", "paths", "needs", "closes", "exit", "estimate", "priority", "summary", "internal"];
const OWNED = { task: TASK_OWNED, question: [...TASK_OWNED, "options", "recommended"] };
const SKIP = Symbol("skip");

const nonEmpty = (list) => (list.length ? list : undefined);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const trimEnd = (s) => s.replace(/\n*$/, "");

export function parseDoc(text, file) {
  const issues = [];
  const err = (line, msg) => issues.push(`${file}:${line}: ${msg}`);
  let parsed;
  try {
    parsed = parse(text, file);
  } catch (e) {
    if (!(e instanceof FrontmatterError)) throw e;
    return { issues: [e.message] };
  }
  const lines = text.split("\n");
  const first = lines.length - parsed.body.split("\n").length;
  const fm = parsed.fm;
  const fmLine = (k) => lines.findIndex((l, i) => i > 0 && i < first && l.startsWith(`${k}:`)) + 1 || 1;
  for (const [k, v] of Object.entries(fm)) {
    if (!DOC_KEYS.includes(k)) err(fmLine(k), `unknown front matter key ${k}`);
    else if (k !== "phases" && Array.isArray(v)) err(fmLine(k), `${k} must be a single value`);
  }
  if (typeof fm.key !== "string" || !SLUG.test(fm.key)) err(fmLine("key"), "key is required and must be a lowercase slug");
  if (typeof fm.title !== "string" || fm.title === "") err(fmLine("title"), "title is required");

  const blocks = [];
  let fence = null;
  for (let i = first; i < lines.length; i++) {
    const raw = lines[i];
    if (fence === null) {
      const m = /^(`{3,})(.*)$/.exec(raw);
      if (m) fence = { ticks: m[1].length, info: m[2].trim(), start: i };
    } else if (new RegExp(`^\`{${fence.ticks},}\\s*$`).test(raw)) {
      if (fence.info === "lanekit" && fence.ticks === 3) blocks.push({ start: fence.start, end: i });
      fence = null;
    }
  }
  if (fence?.info === "lanekit") err(fence.start + 1, "the lanekit block is not closed");
  if (blocks.length === 0 && fence?.info !== "lanekit") err(1, "no ```lanekit block");
  if (blocks.length > 1) err(blocks[1].start + 1, "only one ```lanekit block is allowed");
  if (blocks.length === 0) return { issues };

  const { start, end } = blocks[0];
  const entries = [];
  let cur = null;
  for (let i = start + 1; i < end; i++) {
    const raw = lines[i];
    const line = i + 1;
    if (raw.trim() === "") {
      cur = null;
      continue;
    }
    let key;
    let value;
    try {
      [key, value] = parseLine(raw);
    } catch (e) {
      if (!(e instanceof FrontmatterError)) throw e;
      err(line, e.message);
      cur ??= SKIP;
      continue;
    }
    if (cur === null) {
      const m = key === "task" || key === "question" ? HEADER.exec(typeof value === "string" ? value : "") : null;
      if (key !== "task" && key !== "question") err(line, `a stanza starts with "task:" or "question:", got "${key}:"`);
      else if (!m) err(line, `expected "${key}: <handle>" or "${key}: <handle> = <id>"`);
      if (!m) {
        cur = SKIP;
        continue;
      }
      cur = { kind: key, handle: m[1], id: m[2] ?? null, line, fields: {} };
      entries.push(cur);
      continue;
    }
    if (cur === SKIP) continue;
    if (!FIELDS[cur.kind].includes(key)) err(line, ALL_FIELDS.has(key) ? `field ${key} is not valid for a ${cur.kind}` : `unknown field ${key}`);
    else if (Object.hasOwn(cur.fields, key)) err(line, `duplicate field ${key}`);
    else if (!LIST_FIELDS.has(key) && Array.isArray(value)) err(line, `${key} must be a single value`);
    else cur.fields[key] = { value: key === "options" ? asList(value).map(normaliseOption) : LIST_FIELDS.has(key) ? asList(value) : value, line };
  }
  const cut = start > first && lines[start - 1].trim() === "" ? start - 1 : start;
  const body = [...lines.slice(first, cut), ...lines.slice(end + 1)].join("\n");
  return { issues, doc: { file, fm, body, entries } };
}

export function rewriteIds(text, assigned) {
  const lines = text.split("\n");
  for (const { line, id } of assigned) lines[line - 1] = `${lines[line - 1].replace(/\s+$/, "")} = ${id}`;
  return lines.join("\n");
}

function reaches(from, to, deps) {
  const seen = new Set();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop();
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(deps.get(id) ?? []));
  }
  return false;
}

function relink(state, key, entries) {
  const named = new Set(entries.map((e) => e.id).filter(Boolean));
  const byHandle = new Map();
  for (const r of state.records) {
    if (r.dir === "items" && r.fm.plan === key && r.fm.handle !== undefined && !named.has(r.stem)) byHandle.set(`${r.fm.kind}/${r.fm.handle}`, r.stem);
  }
  return entries.map((e) => {
    const id = e.id === null ? byHandle.get(`${e.kind}/${e.handle}`) : undefined;
    return id === undefined ? e : { ...e, id, relinked: true };
  });
}

export function planDoc(state, doc, { dropDependencies = [], provided = null } = {}) {
  const issues = [];
  const warnings = [];
  const err = (line, msg) => issues.push(`${doc.file}:${line}: ${msg}`);
  const warn = (line, msg) => warnings.push(`${doc.file}:${line}: ${msg}`);
  const { fm } = doc;
  const key = fm.key;
  const entries = relink(state, key, doc.entries);
  const prefix = state.config.idPrefix;
  const idRe = new RegExp(`^${prefix}-\\d{4,}$`);
  const phases = asList(fm.phases);
  const planRec = state.byId.get(key);
  if (planRec && planRec.fm.kind !== "plan") err(1, `${key} is already used by a ${planRec.fm.kind}`);

  const handles = new Set();
  const given = new Map();
  for (const e of entries) {
    if (handles.has(e.handle)) err(e.line, `duplicate handle ${e.handle}`);
    handles.add(e.handle);
    if (e.id === null) continue;
    const rec = state.byId.get(e.id);
    if (!idRe.test(e.id)) err(e.line, `id ${e.id} does not match ${prefix}-NNNN`);
    else if (given.has(e.id)) err(e.line, `${e.id} appears twice`);
    else if (!rec || rec.dir !== "items") err(e.line, `${e.id} is not in the store`);
    else if (rec.fm.kind !== e.kind) err(e.line, `${e.id} is a ${rec.fm.kind}, not a ${e.kind}`);
    else if (rec.fm.plan !== undefined && rec.fm.plan !== key) err(e.line, `${e.id} belongs to plan ${rec.fm.plan}`);
    given.set(e.id, e);
  }
  const fresh = entries.filter((e) => e.id === null);
  const allocation = allocate(state, prefix, fresh.length);
  const idOf = new Map(entries.map((e) => [e.handle, e.id]));
  fresh.forEach((e, i) => idOf.set(e.handle, allocation.ids[i]));

  const deps = new Map();
  const wanted = new Map();
  const kept = [];
  const inDocument = new Set(idOf.values());
  const dropping = new Set(dropDependencies);
  const dropped = new Set();
  for (const e of entries) {
    const f = (n) => e.fields[n]?.value;
    const at = (n) => e.fields[n]?.line ?? e.line;
    const stored = e.id === null ? null : state.byId.get(e.id);
    if (!f("title")) err(e.line, `${e.handle} has no title`);
    if (e.kind === "task" && !f("exit")) {
      if (stored === null || stored?.fm.exit !== undefined) err(e.line, `task ${e.handle} has no exit`);
      else warn(e.line, `task ${e.handle} has no exit`);
    }
    if (e.kind === "task" && !f("tier") && agentOf(state.config).configured) warn(e.line, `task ${e.handle} has no tier`);
    for (const n of f("needs") ?? []) {
      if (!NEED.test(n)) err(at("needs"), `need ${n} is not a lowercase word`);
      else if (provided !== null && !provided.has(n)) warn(at("needs"), `${e.handle} needs ${n}, which no machine profile provides`);
    }
    if (f("phase") !== undefined && phases.length && !phases.includes(f("phase"))) err(at("phase"), `phase ${f("phase")} is not in phases of plan ${key}`);
    const listed = (f("depends") ?? []).map((t) => {
      if (idOf.has(t)) return idOf.get(t);
      if (state.byId.has(t) || state.gaps.has(t)) return t;
      err(at("depends"), `unknown dependency ${t}: not a handle of this plan, nor an item or gap id`);
      return t;
    });
    for (const d of listed) if (dropping.has(d)) err(at("depends"), `${e.handle} lists ${d} in depends, and --drop-dependency ${d} was given`);
    const outside = stored ? asList(stored.fm.depends_on).filter((d) => !inDocument.has(d) && !listed.includes(d)) : [];
    for (const d of outside) {
      if (dropping.has(d)) dropped.add(d);
      else kept.push({ id: stored.stem, depends_on: d });
    }
    const merged = [...new Set([...listed, ...outside.filter((d) => !dropping.has(d))])];
    const old = asList(stored?.fm.depends_on);
    const dependsOn = merged.length === old.length && merged.every((d) => old.includes(d)) ? old : merged;
    if (state.config.gaps) {
      for (const g of f("closes") ?? []) {
        const status = state.gaps.get(g);
        if (status === undefined) err(at("closes"), `closes ${g}: no such gap`);
        else if (status === "closed") err(at("closes"), `closes ${g}: that gap is already closed`);
      }
    }
    deps.set(idOf.get(e.handle), dependsOn);
    wanted.set(e.handle, {
      title: f("title"),
      plan: key,
      phase: f("phase"),
      depends_on: nonEmpty(dependsOn),
      waits_on: f("waits_on"),
      ...(e.kind === "question" ? { options: nonEmpty(f("options") ?? []), recommended: f("recommended") } : {}),
      lane: f("lane"),
      stamp: f("stamp"),
      role: f("role"),
      tier: f("tier"),
      effort: f("effort"),
      paths: nonEmpty(f("paths") ?? []),
      needs: nonEmpty(f("needs") ?? []),
      closes: nonEmpty(f("closes") ?? []),
      exit: f("exit"),
      estimate: f("estimate"),
      priority: f("priority"),
      summary: f("summary"),
      internal: f("internal"),
    });
  }
  const tasks = entries.filter((e) => e.kind === "task");
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const [a, b] = [tasks[i], tasks[j]];
      const [pa, pb] = [wanted.get(a.handle).paths, wanted.get(b.handle).paths];
      const serial = sharedSerialPath(state.config, pa, pb);
      if (serial === null && !pathsOverlap(pa, pb)) continue;
      const [ia, ib] = [idOf.get(a.handle), idOf.get(b.handle)];
      if (reaches(ia, ib, deps) || reaches(ib, ia, deps)) continue;
      if (serial !== null) err(b.line, `tasks ${a.handle} and ${b.handle} are both on the serial path ${serial} and have no dependency between them`);
      else warn(b.line, `tasks ${a.handle} and ${b.handle} have overlapping paths and no dependency between them, so they cannot run in parallel`);
    }
  }
  for (const d of dropping) if (!dropped.has(d)) warn(1, `--drop-dependency ${d}: no item of the document depends on it outside the document`);
  const removed = state.records
    .filter((r) => r.dir === "items" && r.fm.plan === key && !given.has(r.stem) && r.fm.state !== "dropped")
    .map((r) => ({ id: r.stem, title: r.fm.title, state: r.fm.state, kind: r.fm.kind }));
  const result = { issues, warnings, changes: [], assigned: [], relinked: [], kept, removed, writes: {}, message: "" };
  if (issues.length) return result;

  const records = [];
  const owner = new Map();
  const created = today();
  const planValues = { title: fm.title, summary: fm.summary, priority: fm.priority, phases: nonEmpty(phases), exit: fm.exit, internal: fm.internal };
  if (!planRec) {
    records.push({ file: `plans/${key}.md`, stem: key, dir: "plans", fm: orderedFm({ id: key, kind: "plan", state: "proposed", ...planValues, created }), body: doc.body });
    result.changes.push({ new: "plan", id: key, title: fm.title });
    owner.set(`plans/${key}.md`, null);
  } else {
    const change = {};
    for (const [k, v] of Object.entries(planValues)) {
      if (!same(planRec.fm[k], v)) {
        change[k] = v;
        result.changes.push({ id: key, field: k, from: planRec.fm[k], to: v });
      }
    }
    const body = keepLog(doc.body, planRec.body);
    const bodyChanged = trimEnd(planRec.body) !== trimEnd(body);
    if (bodyChanged) result.changes.push({ id: key, field: "body" });
    if (Object.keys(change).length || bodyChanged) {
      records.push(updated(planRec, change, bodyChanged ? body : planRec.body));
      owner.set(planRec.file, null);
    }
  }
  for (const e of entries) {
    const want = wanted.get(e.handle);
    const id = idOf.get(e.handle);
    if (e.id === null) {
      records.push({ file: `items/${id}.md`, stem: id, dir: "items", fm: orderedFm({ id, kind: e.kind, state: "open", ...want, handle: e.handle, created }), body: "" });
      result.changes.push({ new: e.kind, id: null, handle: e.handle, title: want.title });
      result.assigned.push({ line: e.line, handle: e.handle, id });
      owner.set(`items/${id}.md`, e);
      continue;
    }
    const rec = state.byId.get(e.id);
    if (e.relinked) {
      result.changes.push({ relinked: id, handle: e.handle });
      result.relinked.push({ line: e.line, handle: e.handle, id });
    }
    const change = {};
    for (const k of OWNED[e.kind]) {
      if (!same(rec.fm[k], want[k])) {
        change[k] = want[k];
        result.changes.push({ id, field: k, from: rec.fm[k], to: want[k] });
      }
    }
    if (Object.keys(change).length) {
      records.push(updated(rec, change));
      owner.set(rec.file, e);
    }
  }
  const touched = new Set(records.map((r) => r.file));
  const names = new Map(entries.map((e) => [idOf.get(e.handle), e.handle]));
  result.after = withRecords(state, records);
  result.ids = entries.map((e) => idOf.get(e.handle));
  result.fresh = new Set(fresh.map((e) => idOf.get(e.handle)));
  result.handles = names;
  for (const d of findDefects(withRecords(state, records)).filter((x) => x.files.some((f) => touched.has(f)))) {
    const file = d.files.find((f) => touched.has(f));
    let msg = d.msg.replace(/^(items|plans)\/[^:]+: /, "");
    for (const [id, handle] of names) msg = msg.replace(new RegExp(`\\b${id}\\b`, "g"), handle);
    const e = owner.get(file);
    const word = /^([a-z_]+) /.exec(msg)?.[1];
    err(e ? (e.fields[word === "depends_on" ? "depends" : word]?.line ?? e.line) : 1, msg);
  }
  if (issues.length || records.length === 0) return result;
  for (const r of records) result.writes[r.file] = recordText(r);
  if (fresh.length) result.writes["counters.json"] = `${JSON.stringify(allocation.counters, null, 2)}\n`;
  const made = result.assigned.length;
  result.message = `plan(${key}): apply ${made} new, ${records.length - made - (planRec ? 0 : 1)} changed`;
  return result;
}

const FIELD_ORDER = ["title", "phase", "depends", "waits_on", "options", "recommended", "lane", "stamp", "role", "tier", "effort", "paths", "needs", "closes", "exit", "estimate", "priority", "summary", "internal"];

export function exportDoc(state, key) {
  const plan = getRecord(state, key, "plan");
  const items = state.records.filter((r) => r.dir === "items" && r.fm.plan === key).sort((a, b) => numberOf(a.stem) - numberOf(b.stem));
  const handleOf = new Map(items.map((r) => [r.stem, `${r.fm.kind}-${numberOf(r.stem)}`]));
  const fm = { key };
  for (const k of ["title", "summary", "priority", "phases", "exit", "internal"]) if (plan.fm[k] !== undefined) fm[k] = plan.fm[k];
  const lines = ["```lanekit"];
  items.forEach((r, i) => {
    if (i > 0) lines.push("");
    lines.push(`${r.fm.kind}: ${handleOf.get(r.stem)} = ${r.stem}`);
    for (const k of FIELD_ORDER) {
      const v = k === "depends" ? r.fm.depends_on?.map((d) => handleOf.get(d) ?? d) : r.fm[k];
      if (v !== undefined && FIELDS[r.fm.kind].includes(k)) lines.push(formatLine(k, v));
    }
  });
  lines.push("```", "");
  const body = plan.body === "" || plan.body.endsWith("\n") ? plan.body : `${plan.body}\n`;
  return `${serialise(fm, body)}\n${lines.join("\n")}`;
}
