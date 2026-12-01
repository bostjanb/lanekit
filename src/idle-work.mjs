import { registerSource } from "./config.mjs";
import { isGlob, isTag, readRegister, sortGaps, surfaceMatches } from "./gaps.mjs";
import { asList, buildEntries, countersText, ensureValid, recordText, updated } from "./items.mjs";

// The handle that marks a task the runner made itself under run.whenIdle (SPEC 8.12).
export const IDLE_HANDLE = "when-idle-gaps";
const DONE = ["landed", "dropped"];

// A surface token as a path: tags are not paths; a glob stands for its literal directory.
function pathOf(token) {
  if (isTag(token)) return null;
  if (!isGlob(token)) return token.replace(/\/+$/, "");
  const literal = token.slice(0, token.indexOf("*"));
  const dir = literal.slice(0, Math.max(0, literal.lastIndexOf("/")));
  return dir === "" ? null : dir;
}

const under = (p, root) => p === root.replace(/\/+$/, "") || p.startsWith(`${root.replace(/\/+$/, "")}/`);

export function busyPaths(state) {
  return state.records.filter((r) => r.fm.kind === "task" && ["claimed", "review"].includes(r.fm.state)).flatMap((r) => asList(r.fm.paths));
}

// Open gaps of the rule's severities whose surface paths all lie under the rule's paths (any
// path when none are given) and touch no path of a claimed or review task. A gap without a
// path in its surface is never selected. The register is read from origin/<landBranch>, in a
// lane when the project has no main checkout.
export function idleGapCandidates(project, state, rule) {
  const busy = busyPaths(state);
  const { gaps } = readRegister(project, { closed: false, source: registerSource(project, { fetched: true }) });
  return sortGaps(project, gaps).filter((g) => {
    if (g.unreadable || g.status !== "open" || !rule.severity.includes(g.sev)) return false;
    const paths = g.surface.map(pathOf).filter((p) => p !== null);
    if (!paths.length) return false;
    if (rule.paths.length && !paths.every((p) => rule.paths.some((root) => under(p, root)))) return false;
    return !g.surface.some((t) => !isTag(t) && busy.some((b) => surfaceMatches(t, b) || surfaceMatches(b, t)));
  });
}

export function openIdleTask(state, actor) {
  return state.records.find((r) => r.fm.kind === "task" && r.fm.handle === IDLE_HANDLE && r.fm.claimed_by === actor && !DONE.includes(r.fm.state)) ?? null;
}

function brief(rule, actor, chosen, now) {
  const where = rule.paths.length ? `lies under ${rule.paths.join(", ")}` : "lies anywhere in the project";
  return [
    `The runner of ${actor} made this task because no task was eligible (run.whenIdle.gaps).`,
    "",
    `Close up to ${rule.max} of the gaps below. Fix one, close it with lk gap close <id> --note <what proved it> in the same commits, then the next. Leave a gap open when closing it needs a decision or a change outside its surface, and say so in the result.`,
    "",
    "## Selection rule",
    "",
    `Open gaps of severity ${rule.severity.join(", ")} whose surface ${where} and does not overlap the paths of any claimed or review task, in register order (severity, then number), the first ${rule.max}. At ${now.toISOString().slice(0, 16).replace("T", " ")} UTC it selected:`,
    "",
    ...chosen.map((g) => `- ${g.id} (${g.sev}): ${g.sentence} Surface: ${g.surface.join(", ")}.`),
  ].join("\n");
}

// The store write that creates the fallback task, open, for startLane to claim.
export function createIdleTask(store, project, actor, rule, now = new Date()) {
  return store.write((state) => {
    const chosen = idleGapCandidates(project, state, rule).slice(0, rule.max);
    if (!chosen.length) return { writes: {}, message: "", result: null };
    const paths = [...new Set(chosen.flatMap((g) => g.surface.map(pathOf).filter((p) => p !== null)))];
    const entry = { kind: "task", title: `Close up to ${rule.max} gaps`, lane: "server", tier: rule.tier ?? undefined, paths, closes: chosen.map((g) => g.id), body: brief(rule, actor, chosen, now) };
    const built = buildEntries(state, [entry]);
    const rec = updated(built.records[0], { handle: IDLE_HANDLE });
    ensureValid(state, [rec]);
    return { writes: { "counters.json": countersText(built.counters), [rec.file]: recordText(rec) }, message: `new(${rec.stem}): ${rec.fm.title} (whenIdle)`, result: rec.stem };
  });
}
