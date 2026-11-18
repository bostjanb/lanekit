import { asList, isResolved, pathsOverlap } from "./items.mjs";

export function computeWaves(nodes, outside) {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const level = new Map();
  const visiting = new Set();
  const depth = (key) => {
    const n = byKey.get(key);
    if (!n) return 0;
    if (level.has(key)) return level.get(key);
    if (visiting.has(key)) return Infinity;
    visiting.add(key);
    const own = Math.max(0, ...n.deps.map(depth)) + (n.kind === "task" ? 1 : 0);
    visiting.delete(key);
    level.set(key, own);
    return own;
  };
  const tasks = nodes.filter((n) => n.kind === "task");
  for (const t of tasks) depth(t.key);
  const levels = [...new Set(tasks.map((t) => level.get(t.key)).filter(Number.isFinite))].sort((a, b) => a - b);
  const waves = levels.map((l, i) => {
    const members = tasks.filter((t) => level.get(t.key) === l);
    const gates = new Map();
    for (const t of members) {
      for (const d of t.deps) {
        const ref = byKey.has(d) ? (byKey.get(d).kind === "task" ? null : byKey.get(d).ref) : outside(d);
        if (ref) gates.set(d, ref);
      }
    }
    const groups = components(members);
    return {
      wave: i + 1,
      independent: groups.filter((g) => g.length === 1).map((g) => g[0].ref),
      chains: groups.filter((g) => g.length > 1).map((g) => g.map((t) => t.ref)),
      gates: [...gates.values()],
    };
  });
  return { waves, cycle: tasks.filter((t) => !Number.isFinite(level.get(t.key))).map((t) => t.ref) };
}

function components(members) {
  const group = members.map((_, i) => i);
  const root = (i) => (group[i] === i ? i : root(group[i]));
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      if (pathsOverlap(members[i].paths, members[j].paths)) group[root(j)] = root(i);
    }
  }
  const out = new Map();
  members.forEach((m, i) => out.set(root(i), [...(out.get(root(i)) ?? []), m]));
  return [...out.values()];
}

export function itemWaves(state, ids, { fresh = new Set(), handles = new Map() } = {}) {
  const refOf = (r, own) => ({ id: own && fresh.has(r.stem) ? null : r.stem, handle: (own ? handles.get(r.stem) : null) ?? r.fm.handle ?? null, kind: r.fm.kind, title: r.fm.title });
  const nodes = ids
    .map((id) => state.byId.get(id))
    .filter((r) => r && r.fm.state !== "dropped" && !isResolved(state, r.stem))
    .map((r) => ({ key: r.stem, kind: r.fm.kind, deps: asList(r.fm.depends_on), paths: asList(r.fm.paths), ref: refOf(r, true) }));
  const outside = (id) => {
    if (isResolved(state, id)) return null;
    const r = state.byId.get(id);
    return r ? refOf(r, false) : { id, handle: null, kind: state.gaps.has(id) ? "gap" : null, title: null };
  };
  return computeWaves(nodes, outside);
}

export function wavesLines(result, label) {
  if (!result.waves.length && !result.cycle.length) return ["waves: no task left to run"];
  const out = ["waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another"];
  for (const w of result.waves) {
    out.push(`wave ${w.wave}${w.gates.length ? `, gated by ${w.gates.map(label).join(", ")}` : ""}`);
    for (const r of w.independent) out.push(`  ${label(r)}`);
    for (const c of w.chains) out.push(`  ${c.map(label).join(" -> ")}`);
  }
  if (result.cycle.length) out.push(`not placed, in a dependency cycle: ${result.cycle.map(label).join(", ")}`);
  return out;
}
