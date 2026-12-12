import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mainCheckout } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { HEAVY_LOCK, envWith, heavyOf, heldNames, holdSync, namedLock, slotNames } from "./heavy.mjs";
import { asList, buildEntries, countersText, ensureValid, isResolved, orderedFm, recordText } from "./items.mjs";
import { appendLog, runFiles } from "./journal.mjs";
import { bootId, startOf, takeLandLock, waitLockSync, waitingLine } from "./lock.mjs";
import { hasPassed } from "./precheck.mjs";
import { expandCommand, runCommands } from "./shell.mjs";
import { markDone } from "./commands/done.mjs";
import { reopen } from "./commands/reject.mjs";

export const DEFAULTS = { min: 3, maxGates: 4, maxPushRetries: 3 };
// Names the file that lists the incoming files, one path per line, for a gate that runs
// after the work branch moved (SPEC 7.3).
export const INCOMING_ENV = "LANEKIT_INCOMING_FILES";
// Names the file that lists the test files a gate script is asked to run, one path per line
// (SPEC 7.3).
export const TEST_FILES_ENV = "LANEKIT_TEST_FILES";
// The question a bundle raises when the gate's environment is at fault.
const ENVIRONMENT_HANDLE = "bundle-gate-environment";
const MESSAGE_LINES = 20;
// From this exit code up a command did not run to its own end (SPEC 8.4).
const NOT_COMPLETED = 126;
const AUTHORS_SHOWN = 3;
const IDS_SHOWN = 3;
const REVIEW = "refs/remotes/origin/review/";
const lines = (text) => text.split("\n").filter(Boolean);
const short = (sha) => sha.slice(0, 7);

// The store lock of a project (SPEC 7.3): a bundle and the worker that started it write the
// same store checkout, and a write is several git commands, so each takes this lock around
// a write of its own. The bundle waits for it, the worker tries it and writes at its next
// poll. A lock whose holder is gone is taken over at once (the rule of every lock, 4.4).
export const storeLockName = (project) => `store-${encodeURIComponent(project)}.lock`;
// How long a bundle waits for the store lock, in seconds: LANEKIT_STORE_WAIT_SEC, by default
// 300, which is longer than one store write of the worker takes even when its push and its
// fetch each run into the time limit of a git command. Read as LANEKIT_GIT_TIMEOUT_SEC is
// (SPEC 4.1), but 0 is refused as well: there 0 means no limit, and a wait of 0 seconds could
// be read as that or as no wait at all.
export function storeWaitSec() {
  const text = (process.env.LANEKIT_STORE_WAIT_SEC ?? "").trim();
  if (text === "") return 300;
  if (!/^\d+(\.\d+)?$/.test(text) || Number(text) === 0) {
    throw new UsageError(`LANEKIT_STORE_WAIT_SEC must be a number of seconds above 0, not ${JSON.stringify(text)}`);
  }
  return Number(text);
}

// A text on one line, its lines joined as the lines of a refusal are.
const oneLine = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean).join(" / ");

// "A, B, C and 9 more": the first ids of a list and how many follow, for a line that must
// stay short however many tasks a bundle has.
export function someIds(ids, shown = IDS_SHOWN) {
  const more = ids.length - shown;
  return `${ids.slice(0, shown).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// What a bundle does now in one line: the phase and the first of its tasks. A phase that ends
// with a colon loses it when it has no task.
const activityOf = (phase, ids, shown) => (ids.length ? `${phase} ${someIds(ids, shown)}` : phase.replace(/:$/, ""));

// The activity of a bundle's record (bundleNow) in at most `max` characters, for a row that
// has more to say after it: with fewer ids, and when not even one fits, with their number.
export function shortActivity(now, max) {
  for (let shown = Math.min(IDS_SHOWN, now.ids.length); shown > 0; shown--) {
    const text = activityOf(now.phase, now.ids, shown);
    if ([...text].length <= max) return text;
  }
  return now.ids.length ? `${now.phase} ${now.ids.length} task(s)` : now.activity;
}

// What a running bundle does now, for the worker's heartbeat and lk status:
// runs/<project>/<lane>.bundle.json, { pid, start, boot, phase, ids, activity, since }, gone
// when the bundle ends. `activity` is the phase and the first ids on one line, `start` and
// `boot` tell the process that wrote it from a later one with the same pid.
export const nowFile = (home, project, lane) => path.join(runFiles(home, project, lane).dir, `${lane}.bundle.json`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The start time `ps` reports on macOS is in whole seconds; a lock allows the same slack.
const START_SLACK = 2;

// Whether the process that wrote the record still runs, by the rule of a lock (SPEC 4.4): its
// pid runs, the machine was not booted since, and the pid started when the record says. A
// record without a start time counts only where no start time can be read.
function written(json) {
  if (!alive(json.pid)) return false;
  const boot = bootId();
  if (json.boot && boot && json.boot !== boot) return false;
  const start = startOf(json.pid);
  if (start === null) return json.start === undefined;
  return typeof json.start === "number" && Math.abs(start - json.start) <= START_SLACK;
}

const isText = (x) => typeof x === "string";

// The record of the bundle that runs in the lane, or null: one a process left that is gone,
// and a file that is not such a record, are null. Its texts are one line each.
export function bundleNow(home, project, lane) {
  try {
    const json = JSON.parse(fs.readFileSync(nowFile(home, project, lane), "utf8"));
    if (!Number.isInteger(json?.pid) || ![json.activity, json.phase].every(isText) || !Array.isArray(json.ids) || !json.ids.every(isText)) return null;
    const now = { ...json, activity: oneLine(json.activity), phase: oneLine(json.phase), ids: json.ids.map(oneLine) };
    return now.activity.startsWith("bundle ") && written(json) ? now : null;
  } catch {
    return null;
  }
}

// The lane log and the record of what the bundle does now (SPEC 7.3). Neither may stop a
// bundle or change how it ends: a write that fails is left out, and the first one goes to
// `warn` once. A log entry is one line.
function tracker(ctx, warn) {
  const files = runFiles(ctx.home, ctx.project.project, ctx.lane.name);
  const file = nowFile(ctx.home, ctx.project.project, ctx.lane.name);
  const self = { pid: process.pid, start: startOf(process.pid) ?? undefined, boot: bootId() ?? undefined };
  let told = false;
  const quiet = (write) => {
    try {
      write();
    } catch (e) {
      if (!told) warn(`the bundle's log or record could not be written (${oneLine(e.message)}), so the lane log and lk status miss some or all of this bundle`);
      told = true;
    }
  };
  return {
    log: (message) =>
      quiet(() => {
        fs.mkdirSync(files.dir, { recursive: true });
        appendLog(files.log, `${new Date().toISOString()} bundle ${oneLine(message)}`);
      }),
    // `phase` is the words before the ids: "bundle merging", "bundle gate 1/4:".
    now: (phase, ids) =>
      quiet(() => {
        const tmp = `${file}.tmp-${process.pid}`;
        try {
          fs.mkdirSync(files.dir, { recursive: true });
          fs.writeFileSync(tmp, `${JSON.stringify({ ...self, phase, ids, activity: activityOf(phase, ids), since: new Date().toISOString() })}\n`);
          fs.renameSync(tmp, file);
        } catch (e) {
          fs.rmSync(tmp, { force: true });
          throw e;
        }
      }),
    end: () => quiet(() => fs.rmSync(file, { force: true })),
  };
}

const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\r", "");

// The path of a file as the checkout names it: relative to it, whatever the output printed.
function inCheckout(cwd, file) {
  if (!path.isAbsolute(file)) return path.normalize(file);
  const real = fs.realpathSync(cwd);
  return path.relative(file.startsWith(`${real}/`) ? real : cwd, file);
}

const isFile = (cwd, file) => !file.startsWith("..") && fs.statSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile() === true;

// The tests an output names as failed, `{ file, name, detail, listed }` each (SPEC 8.4): those of
// node --test, from its spec reporter or as TAP, and the files listed under a line such as
// "Failed integration tests". `name` is null for a file that failed as a whole, `file` is
// empty where the output does not say it, `listed` whether the file is in such a list. A
// listed file with a named test in it is not added beside that test. A line of a list that
// names no file is `{ file: "", name: <the line>, unread: true }`.
export function failingTests(output, cwd) {
  const all = plain(output).split("\n");
  const found = [];
  const listed = [];
  const unread = [];
  const add = (file, name, detail) => found.push({ file, name: name === file ? null : name, detail: detail.join("\n").trimEnd() });
  for (let i = 0; i < all.length; i++) {
    const at = /^test at (.+?):\d+:\d+$/.exec(all[i]);
    const cross = at && /^✖ (.+?)(?: \([\d.]+ms\)( # .*)?)?$/.exec(all[i + 1] ?? "");
    if (cross) {
      // Node 22 lists a todo test among the failing ones, its reason after the duration.
      if (cross[2]) continue;
      let end = i + 2;
      while (end < all.length && (all[end] === "" || all[end].startsWith("  "))) end += 1;
      add(inCheckout(cwd, at[1]), cross[1], all.slice(i + 2, end));
      continue;
    }
    const tap = /^(\s*)not ok \d+(?: - (.*))?$/.exec(all[i]);
    if (tap) {
      const end = all[i + 1] === `${tap[1]}  ---` ? all.indexOf(`${tap[1]}  ...`, i + 1) : -1;
      const block = end === -1 ? [] : all.slice(i + 2, end);
      const name = tap[2] ?? "";
      // A test that failed only because one under it did is not named beside it.
      if (/ # (todo|skip)\b/i.test(name) || block.some((l) => l.trim() === "failureType: 'subtestsFailed'")) continue;
      const where = block.map((l) => /^\s*location: '(.+):\d+:\d+'$/.exec(l)).find(Boolean);
      add(where ? inCheckout(cwd, where[1]) : "", name, block);
      continue;
    }
    if (!/^\W*failed ([\w-]+ )?tests?( files| suites)?\s*(\(\d+\))?:?\s*$/i.test(all[i])) continue;
    // The list runs to the first blank line after it starts. A line in it that names no file
    // of the checkout makes it one lk cannot read whole.
    let j = i + 1;
    while (j < all.length && all[j].trim() === "") j += 1;
    for (; j < all.length && all[j].trim() !== ""; j++) {
      const words = all[j].split(/\s+/).map((w) => w.replace(/^[^\w./@]+|[^\w]+$/g, "").replace(/(:\d+){1,2}$/, ""));
      const files = words.filter((w) => w.includes(".")).map((w) => inCheckout(cwd, w)).filter((f) => isFile(cwd, f));
      if (!files.length) unread.push(all[j].trim());
      listed.push(...files);
    }
  }
  const named = new Set(found.map((f) => f.file));
  for (const file of new Set(listed)) if (!named.has(file)) add(file, file, []);
  return [...found.map((f) => ({ ...f, listed: listed.includes(f.file) })), ...unread.map((name) => ({ file: "", name, detail: "", listed: true, unread: true }))];
}

// The names of the tests an output of node --test says passed, from its spec or TAP reporter.
// A test skipped or marked todo did not pass.
export function passedTests(output) {
  const names = new Set();
  for (const l of plain(output).split("\n")) {
    const m = /^\s*✔ (.+?) \([\d.]+ms\)$/.exec(l) ?? /^\s*ok \d+ - (.*)$/.exec(l);
    if (m && !/ # (todo|skip)\b/i.test(m[1])) names.add(m[1]);
  }
  return names;
}

// A failing test on one line.
export const testLine = (f) => (f.name === null ? f.file : `${f.file ? `${f.file}: ` : ""}${f.name}`);

// The failures of `mine` that are not among those of the base; null when one of the two names
// none, so that there is nothing to compare. A file that failed as a whole on the base covers
// every test of it, and of two tests with one name one on the base covers one.
export function newFailures(mine, base) {
  if (!mine.length || !base.length) return null;
  const whole = new Set(base.filter((f) => f.name === null).map((f) => f.file));
  const left = new Map();
  const key = (f) => `${f.file}\n${f.name ?? ""}`;
  for (const f of base) left.set(key(f), (left.get(key(f)) ?? 0) + 1);
  return mine.filter((f) => {
    if (whole.has(f.file)) return false;
    const n = left.get(key(f)) ?? 0;
    if (n > 0) left.set(key(f), n - 1);
    return n === 0;
  });
}

// How to run the one test file `file` of a gate command, `{ line, listed }`, or null when lk
// cannot tell. A plain `node --test` command gets the file in place of its files. A command
// that names TEST_FILES_ENV, itself or in a file of the checkout it names, reads it there.
export function oneFile(line, file, cwd) {
  if (!isFile(cwd, file)) return null;
  const words = line.trim().split(/\s+/);
  const at = words.indexOf("--test");
  if (at > 0 && words.slice(0, at).some((w) => /^(.*\/)?node$/.test(w)) && !/[;&|<>()$`'"\\#\n]/.test(line)) {
    // A word after a flag without "=" may be the flag's value, not a file.
    const rest = words.slice(at + 1);
    const plainFiles = rest.every((w, i) => w !== "--" && (w.startsWith("-") || (/[./*]/.test(w) && (i === 0 || !rest[i - 1].startsWith("-") || rest[i - 1].includes("=")))));
    // One shard of one file may be no file at all, which is green. The coverage of one file
    // is not that of all: it misses a threshold on any commit.
    if (!plainFiles || /--test-(shard|coverage-)/.test(line)) return null;
    return { line: [...words.slice(0, at + 1), ...rest.filter((w) => w.startsWith("-")), `'${file.replaceAll("'", "'\\''")}'`].join(" "), listed: false };
  }
  const reads = line.includes(TEST_FILES_ENV) || words.some((w) => isFile(cwd, path.normalize(w)) && fs.readFileSync(path.join(cwd, w), "utf8").includes(TEST_FILES_ENV));
  return reads ? { line, listed: true } : null;
}

// Runs "$1" with its output shown as it comes, each stream on its own, and copied to "$2".
// The status goes through "$3", as that of a pipeline is tee's.
const TEE = `{ { sh -c "$1" 2>&1 1>&3 3>&-; echo $? >"$3"; } | tee -a "$2" >&2 3>&-; } 3>&1 | tee -a "$2"; exit "$(cat "$3")"`;

function runTee(line, cwd, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-gate-"));
  try {
    const out = path.join(dir, "out");
    fs.writeFileSync(out, "");
    const r = spawnSync("sh", ["-c", TEE, "sh", line, out, path.join(dir, "code")], { cwd, stdio: "inherit", env });
    return { code: r.status ?? 128, output: fs.readFileSync(out, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// holdAlone (heavy.mjs) for a bundle, which is synchronous: every heavy slot, and before them
// the locks that `commands` name at their start.
function holdAloneSync(heavy, line, commands, onWait) {
  if (heldNames().includes(HEAVY_LOCK)) return { release: () => {}, env: process.env };
  const slots = slotNames(heavy.slots);
  const named = commands.map(namedLock).filter((n) => n && !slots.includes(n));
  const names = [...new Set([...named, ...slots])].filter((n) => !heldNames().includes(n));
  const held = [];
  const release = () => held.splice(0).reverse().forEach((r) => r());
  try {
    for (const name of names) held.push(waitLockSync(heavy.home, name, { info: { actor: heavy.actor, command: line, since: new Date().toISOString() }, onWait }));
  } catch (e) {
    release();
    throw e;
  }
  return { release, env: names.reduce((env, name) => envWith(name, env), process.env) };
}

// What a red command said, for telling whether two runs failed the same way: the last lines
// of its output without what differs from run to run. Empty when it said nothing.
export function messageOf(output) {
  return plain(output)
    .split("\n")
    .map((l) => l.trim().replace(/\b(\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d([.,]\d+)?Z?/g, "<time>").replace(/duration_ms:? [\d.]+/g, "<time>").replace(/\b\d+(\.\d+)?\s?m?s\b/g, "<time>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>"))
    .filter(Boolean)
    .slice(-MESSAGE_LINES)
    .join("\n");
}

const seconds = (from) => `${Math.round((Date.now() - from) / 1000)}s`;

// What a task's branch is built on: the tasks it depends on and the ones it is stacked on.
const needs = (rec) => [...new Set([...asList(rec.fm.depends_on), ...asList(rec.fm.stacked_on)])];

// The tip of every review branch this checkout knows, by task id.
export function reviewTips(cwd) {
  const out = new Map();
  for (const line of lines(git(["for-each-ref", "--format=%(objectname) %(refname)", REVIEW], { cwd }))) {
    const [sha, ref] = line.split(" ");
    out.set(ref.slice(REVIEW.length), sha);
  }
  return out;
}

// By plan and phase, each task after the tasks it needs (SPEC 7.3).
export function bundleOrder(state, tasks) {
  const phaseAt = (r) => asList(state.byId.get(r.fm.plan)?.fm.phases).indexOf(r.fm.phase);
  const sorted = [...tasks].sort((a, b) => String(a.fm.plan ?? "").localeCompare(String(b.fm.plan ?? "")) || phaseAt(a) - phaseAt(b) || a.stem.localeCompare(b.stem));
  const ids = new Set(sorted.map((r) => r.stem));
  const placed = new Set();
  const out = [];
  while (out.length < sorted.length) {
    const left = sorted.filter((r) => !placed.has(r.stem));
    const next = left.find((r) => needs(r).every((d) => !ids.has(d) || placed.has(d))) ?? left[0];
    placed.add(next.stem);
    out.push(next);
  }
  return out;
}

// The tasks a bundle takes, in bundle order, and why each other task in review waits
// (SPEC 7.3). `tips` are the review branches, `inWork(sha)` whether the work branch has a commit.
export function readyTasks(state, project, tips, inWork, { plan = null } = {}) {
  const waiting = [];
  let ready = [];
  for (const rec of state.records) {
    if (rec.fm.kind !== "task" || rec.fm.state !== "review" || (plan !== null && rec.fm.plan !== plan)) continue;
    const tip = tips.get(rec.stem);
    const why = !tip
      ? `origin/review/${rec.stem} does not exist`
      : rec.fm.result_red
        ? "its result is red"
        : project.precheck.length && !hasPassed(rec, tip)
          ? `no passing precheck for ${short(tip)}`
          : inWork(tip)
            ? `${short(tip)} is in ${project.landBranch} already; lk reconcile lands it`
            : null;
    if (why === null) ready.push(rec);
    else waiting.push({ id: rec.stem, why });
  }
  for (let changed = true; changed; ) {
    changed = false;
    const ids = new Set(ready.map((r) => r.stem));
    for (const rec of ready) {
      const missing = needs(rec).find((d) => !ids.has(d) && !isResolved(state, d));
      if (missing === undefined) continue;
      const on = state.byId.get(missing);
      waiting.push({ id: rec.stem, why: `needs ${missing}, which is ${on ? on.fm.state : "unknown"} and not in the bundle` });
      ready = ready.filter((r) => r !== rec);
      changed = true;
    }
  }
  return { ready: bundleOrder(state, ready), waiting: waiting.sort((a, b) => a.id.localeCompare(b.id)) };
}

// The first serial path that both the branch and the work branch changed since the branch
// was cut, or null (SPEC 7.3). The diff decides, not the paths the task declares.
export function serialClash(cwd, serialPaths, work, tip) {
  if (!serialPaths.length) return null;
  const base = gitTry(["merge-base", work, tip], { cwd });
  if (base.code !== 0) return null;
  const changed = (to, s) => git(["diff", "--name-only", base.stdout.trim(), to, "--", s], { cwd }).trim() !== "";
  return serialPaths.find((s) => changed(tip, s) && changed(work, s)) ?? null;
}

function shaOf(cwd, ref) {
  const r = gitTry(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

// What a bundle would take now: the work branch's tip, the review tips, the ready tasks in
// order and the tasks that wait. Reads the refs of the last fetch.
export function survey(ctx, cwd, plan = null) {
  const { project } = ctx;
  const start = shaOf(cwd, `refs/remotes/origin/${project.landBranch}`);
  if (start === null) throw new Refused(`origin/${project.landBranch} does not exist`);
  const tips = reviewTips(cwd);
  const inWork = (sha) => gitTry(["merge-base", "--is-ancestor", sha, start], { cwd }).code === 0;
  return { start, tips, ...readyTasks(ctx.state, project, tips, inWork, { plan }) };
}

// The end of what git said, on one line.
const gitWords = (stderr) => lines(stderr.trim()).slice(-3).join(" / ") || "unknown error";

// Bundle merges run with --no-verify: they are lanekit's own commits, and a repository
// commit-msg hook (commitlint) would refuse "merge <id>: <title>" and stop the merge.
function conflicted(cwd, stderr = "") {
  const files = lines(git(["diff", "--name-only", "--diff-filter=U"], { cwd }));
  gitTry(["merge", "--abort"], { cwd });
  gitTry(["reset", "--quiet", "--hard"], { cwd });
  if (files.length) return files.join(", ");
  return `no file (git: ${gitWords(stderr)})`;
}

// What the work branch gained from `from` to `to`: how many commits, by whom, in which files.
// -z keeps a file name as it is; without it git quotes a name that is not ASCII. A renamed
// file is both of its paths (--no-renames), whatever diff.renames says.
function incoming(cwd, from, to) {
  return {
    commits: Number(git(["rev-list", "--count", `${from}..${to}`], { cwd }).trim()),
    authors: [...new Set(lines(git(["log", "--format=%an", `${from}..${to}`], { cwd })))],
    files: git(["diff", "--name-only", "--no-renames", "-z", from, to], { cwd }).split("\0").filter(Boolean),
  };
}

// "push refused: main moved by 2 commit(s) by sam, kim", or "main moved ... during the gate"
// when lk saw it at its fetch and tried no push. A few authors at most, then how many more.
export function movedLine(work, m) {
  const more = m.authors.length - AUTHORS_SHOWN;
  const by = `${m.authors.slice(0, AUTHORS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return `${m.refused ? "push refused: " : ""}${work} moved by ${m.commits} commit(s) by ${by}${m.refused ? "" : " during the gate"}`;
}

// Runs `run` with INCOMING_ENV naming a file of `files`. runCommands gives its commands the
// environment of this process, so the variable is set here for as long as they run.
function withIncoming(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-incoming-"));
  process.env[INCOMING_ENV] = path.join(dir, "files");
  try {
    fs.writeFileSync(process.env[INCOMING_ENV], files.map((f) => `${f}\n`).join(""));
    return run();
  } finally {
    delete process.env[INCOMING_ENV];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Step 6 of a bundle (SPEC 7.3): pushes the gated bundle `commit`, built on the tip `start`
// of the work branch, and returns once the work branch has a bundle commit:
//   { from, commit, ref, drop }
// commit is the bundle commit that was pushed and from the tip it is built on; ref is what
// this bundle kept under refs/wip, null when it kept nothing, and drop() deletes it, for the
// caller to run when the tasks are marked.
// A work branch that gained commits since `start` gets the bundle built again on its new tip
// with `seal(tip)`, which is gated with `gate(commands)`, at most bundle.maxPushRetries
// times. The latest gated commit is kept under refs/wip on origin from here until drop(),
// and every refusal says where it is. Each move, each commit built again, each gate run on
// one and each ref written goes to the bundle's log through `track`.
function pushGated(ctx, cwd, out, { start, commit, ids, seal, gate, track }) {
  const { project } = ctx;
  const work = project.landBranch;
  const maxRetries = project.bundle?.maxPushRetries ?? DEFAULTS.maxPushRetries;
  const own = project.bundle?.incomingGate ?? [];
  const refOf = (sha) => `refs/wip/${ctx.machine.machine}/${ctx.lane.name}/bundle-${short(sha)}`;
  const within = (a, b) => gitTry(["merge-base", "--is-ancestor", a, b], { cwd }).code === 0;
  let head = commit;
  let seen = start;
  // What origin holds under refs/wip, { ref, sha }, and why it does not hold the head.
  let kept = null;
  let unkept = "";
  const drop = (ref) => {
    const r = gitTry(["push", "origin", `:${ref}`], { cwd });
    if (r.code !== 0) out.warnings.push(`could not delete ${ref} on origin: ${gitWords(r.stderr)}`);
  };
  // Writes the head to a ref of its own name, then drops the ref of the commit before it. A
  // write that fails stops nothing: the warning says so when the bundle lands, where() when
  // it does not.
  const keep = () => {
    const ref = refOf(head);
    const r = gitTry(["push", "origin", `${head}:${ref}`], { cwd });
    if (r.code !== 0) {
      unkept = `writing ${ref} to origin failed (${gitWords(r.stderr)})`;
      out.warnings.push(`the gated commit ${short(head)} was not kept on origin: ${unkept}`);
      track.log(`not kept ${short(head)} on origin: ${unkept}`);
      return;
    }
    if (kept) drop(kept.ref);
    kept = { ref, sha: head };
    track.log(`kept ${short(head)} at ${ref} on origin`);
  };
  const where = () => {
    if (kept?.sha === head) return `the gated commit is kept at ${kept.ref} on origin`;
    const only = `the gated commit ${short(head)} is only in the reflog of lane ${ctx.lane.name}, as ${unkept}`;
    return kept ? `${only}; ${kept.ref} on origin holds the earlier gated commit ${short(kept.sha)}` : only;
  };
  const stopped = (line, why) => new Refused(`${line}; ${why}; ${where()}: land it by hand, or run lk bundle again`);
  const failed = (what, stderr) => new Refused(`${what} (${lines(stderr.trim()).join(" / ") || "unknown error"}), so no task landed; ${where()}; run lk bundle again`);
  // The tip of the work branch on origin now; null when the fetch fails.
  const tipNow = () => {
    const r = gitTry(["fetch", "--quiet", "origin", `+refs/heads/${work}:refs/remotes/origin/${work}`], { cwd });
    return r.code === 0 ? shaOf(cwd, `refs/remotes/origin/${work}`) : null;
  };
  // Whether `tip` has something the head does not. A work branch that went back to a commit
  // the head has is not news: the push puts the head on it, as it did before lk fetched here.
  const news = (tip) => tip !== null && tip !== seen && !within(tip, head);

  keep();
  for (;;) {
    track.now("bundle landing", ids);
    // A fetch that fails does not stop the push: origin refuses it when the branch moved.
    let tip = tipNow();
    let refused = false;
    if (!news(tip)) {
      const pushed = gitTry(["push", "origin", `${head}:refs/heads/${work}`], { cwd });
      if (pushed.code === 0) break;
      tip = tipNow();
      // The push arrived and only its answer was lost, whatever was pushed on it since.
      if (tip !== null && within(head, tip)) break;
      if (!news(tip)) throw failed(`the push of the bundle to ${work} failed`, pushed.stderr);
      refused = true;
    }
    // A tip without the commits the bundle is built on is another history, and a merge
    // would bring back what someone took out of the work branch.
    if (!within(seen, tip)) {
      throw stopped(
        `${refused ? "push refused: " : ""}${work} was rewritten${refused ? "" : " during the gate"}`,
        `its new tip ${short(tip)} does not have ${short(seen)}, which the bundle is built on, so nothing was pushed and no task was touched`,
      );
    }
    const m = { refused, tip, ...incoming(cwd, seen, tip) };
    const line = movedLine(work, m);
    track.log(line);
    if (out.moved.length >= maxRetries) {
      throw stopped(line, `this bundle was built again on a new tip ${out.moved.length} time(s) and bundle.maxPushRetries is ${maxRetries}, so nothing was pushed and no task was touched`);
    }
    const next = seal(tip);
    if (next.conflict) {
      throw stopped(line, `merging the tasks of the bundle into the new tip conflicts in ${next.conflict}, so nothing was pushed and no task was touched`);
    }
    track.log(`built again on ${short(tip)} as ${short(next.commit)}`);
    const which = own.length ? "incoming" : "full";
    out.incomingGates += 1;
    const failure = withIncoming(m.files, () => gate(`${which} gate after move ${out.moved.length + 1}/${maxRetries}`, ids, own.length ? own : project.gate, tip));
    if (failure !== null) {
      throw stopped(line, `lk built the bundle again on the new tip, and the ${which} gate is red there (${failure.message}), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before ${work} moved`);
    }
    head = next.commit;
    seen = tip;
    out.moved.push({ refused, commits: m.commits, authors: m.authors, files: m.files.length, tip, commit: head, gate: which });
    keep();
  }
  return { from: seen, commit: head, ref: kept?.ref ?? null, drop: () => kept && drop(kept.ref) };
}

// The question about a gate whose environment fails, one open at a time for a command. Returns
// its id.
function askEnvironment(ctx, failure, sets) {
  return ctx.store.write((state) => {
    const title = `The bundle gate fails the same way for tasks that share nothing: ${oneLine(failure.line)}`;
    const open = state.records.find((r) => r.fm.kind === "question" && r.fm.state === "open" && r.fm.handle === ENVIRONMENT_HANDLE && r.fm.title === title);
    if (open) return { writes: {}, message: `ask(${open.stem}): asked already`, result: open.stem };
    const said = plain(failure.output).split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-MESSAGE_LINES);
    const body = `A bundle in lane ${ctx.lane.name} of ${ctx.machine.machine} gated ${sets.map((ids) => ids.join(", ")).join(" and then ")}, and the command failed with the same message both times, so the fault is in what the gate runs in (a database, a service, a file that stayed). The tasks stay in review: nothing was sent back. Put it right, answer this and run lk bundle again.\n\n${said.map((l) => `    ${l}`).join("\n")}`;
    const built = buildEntries(state, [{ kind: "question", title, waits_on: ctx.machine.user, body }]);
    const rec = { ...built.records[0], fm: orderedFm({ ...built.records[0].fm, handle: ENVIRONMENT_HANDLE }) };
    ensureValid(state, [rec]);
    return { writes: { "counters.json": countersText(built.counters), [rec.file]: recordText(rec) }, message: `ask(${rec.stem}): the gate's environment`, result: rec.stem };
  });
}

// One bundle (SPEC 7.3), in the clean checkout `cwd` of lane `ctx.lane`. Returns
//   { commit, landed: [id], sentBack: [{ id, why }], left: [{ id, why }], gates, incomingGates, moved, notTheirs, warnings }
// notTheirs are the test files that were red in a gate run and not for the tasks, [{ file, why }].
// commit is the bundle commit on the work branch, null when nothing reached it. moved has
// one entry for each time the work branch moved under the bundle and the bundle was built
// again on its new tip:
//   { refused, commits, authors: [name], files, tip, commit, gate: "incoming" | "full" }
export function bundle(ctx, cwd, { plan = null } = {}) {
  const { project } = ctx;
  const work = project.landBranch;
  const base = project.integrationBranch;
  const maxGates = project.bundle?.maxGates ?? DEFAULTS.maxGates;
  // Read before anything is done: a value that is refused must not stop a bundle after its push.
  const waitSec = storeWaitSec();
  const out = { commit: null, landed: [], sentBack: [], left: [], gates: 0, incomingGates: 0, moved: [], notTheirs: [], warnings: [] };
  const track = tracker(ctx, (warning) => out.warnings.push(warning));
  const release = takeLandLock(ctx.home, project.project);
  const names = (recs) => recs.map((r) => r.stem).join(", ");
  // Runs one store write of the bundle under the store lock. `what` is the write, `unless`
  // what follows when the lock stays held past the wait.
  const storeWrite = (what, unless, write) => {
    let free;
    try {
      free = waitLockSync(ctx.home, storeLockName(project.project), {
        info: { actor: ctx.actor, command: `lk bundle: ${what}`, since: new Date().toISOString() },
        waitSec,
        onWait: (holder) => track.log(`${what} waits for the store lock: ${waitingLine(holder)}`),
      });
    } catch (e) {
      if (e instanceof Refused) throw new Refused(`the store lock stayed held (lk ${e.message}), so ${unless}`);
      throw e;
    }
    try {
      return write();
    } finally {
      free();
    }
  };
  // Only a gate after a move has the incoming files: a value lk itself was started with
  // must not reach the first gate. Only a rerun of one test file has the other variable.
  delete process.env[INCOMING_ENV];
  delete process.env[TEST_FILES_ENV];
  try {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    out.left.push(...waiting);
    if (!ready.length) return out;
    track.log(`start on ${work} ${short(start)}: ${names(ready)}${waiting.length ? `; ${waiting.length} task(s) wait` : ""}`);
    track.now("bundle merging", ready.map((r) => r.stem));
    const clashes = new Map(ready.map((r) => [r.stem, serialClash(cwd, project.serialPaths ?? [], start, tips.get(r.stem))]));

    git(["checkout", "--quiet", "--detach", start], { cwd });
    if (base && base !== work && shaOf(cwd, `refs/remotes/origin/${base}`) !== null) {
      const merged = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `merge ${base} into ${work}`, `origin/${base}`], { cwd });
      if (merged.code !== 0) {
        throw new Refused(`merging origin/${base} into ${work} conflicts in ${conflicted(cwd, merged.stderr)}; nothing was pushed and no task was touched. Merge ${base} into ${work} by hand, push it, and run lk bundle again`);
      }
    }
    const root = git(["rev-parse", "HEAD"], { cwd }).trim();

    const gone = new Set();
    const sendBack = (rec, why) => {
      gone.add(rec.stem);
      // Only the store write is made under the store lock, not the fetch and the pushes that
      // move the review branch after it.
      const store = { write: (fn) => storeWrite(`send back ${rec.stem}`, `${rec.stem} was not sent back and nothing was pushed; run lk bundle again`, () => ctx.store.write(fn)) };
      const warn = reopen({ ...ctx, store }, cwd, rec.stem, why);
      if (warn) out.warnings.push(warn);
      out.sentBack.push({ id: rec.stem, why });
      track.log(`sent back ${rec.stem}: ${why}`);
    };
    const leave = (rec, why) => {
      gone.add(rec.stem);
      out.left.push({ id: rec.stem, why });
      track.log(`left ${rec.stem} in review: ${why}`);
    };
    for (const rec of ready) {
      const s = clashes.get(rec.stem);
      if (s) sendBack(rec, `review/${rec.stem} changes ${s}, which changed in ${work} since the branch was cut: rebase onto origin/${work} and redo that change on top`);
    }

    // The tasks of `tasks` that merge onto `from`, and the commit that has them.
    const mergeOnto = (from, tasks) => {
      git(["checkout", "--quiet", "--detach", from], { cwd });
      const merged = [];
      for (const rec of tasks) {
        if (gone.has(rec.stem)) continue;
        const lost = needs(rec).find((d) => gone.has(d));
        if (lost !== undefined) {
          leave(rec, `needs ${lost}, which left the bundle`);
          continue;
        }
        const r = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `merge ${rec.stem}: ${rec.fm.title}`, tips.get(rec.stem)], { cwd });
        if (r.code !== 0) sendBack(rec, `merging review/${rec.stem} into ${work} conflicts in ${conflicted(cwd, r.stderr)}: rebase onto origin/${work}`);
        else {
          merged.push(rec);
          track.log(`merged ${rec.stem} (${short(tips.get(rec.stem))})`);
        }
      }
      return { tip: git(["rev-parse", "HEAD"], { cwd }).trim(), merged };
    };

    const accepted = [];
    const red = new Map();
    let rootGreen = null;
    const heavy = heavyOf(ctx);
    const runFile = ({ line, listed }, file, env) => {
      if (!listed) return runTee(line, cwd, env);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-tests-"));
      try {
        fs.writeFileSync(path.join(dir, "files"), `${file}\n`);
        return runTee(line, cwd, { ...env, [TEST_FILES_ENV]: path.join(dir, "files") });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const notTheirs = (label, file, why) => {
      track.log(`${label}: ${file} is ${why}, so it is not the tasks'`);
      if (out.notTheirs.some((n) => n.file === file && n.why === why)) return;
      out.notTheirs.push({ file, why });
      out.warnings.push(`${file} was red in the ${label} and is not the tasks': it is ${why}`);
    };
    // What a test file did on a base, by base, command and file: one run for a bundle.
    const onBase = new Map();
    // Whose a red command is, entry `at` of the commands `list` of a gate run (SPEC 7.3) that
    // ended as `r`: null when every test file that failed is green alone or red on `base` too,
    // else `{ line, output, failing, proven }`: the red command and what it said, the failing
    // tests that are the tasks', where known, and whether the base was seen without them.
    // `base` is null in the run without any task, whose commit is the base: there `blamed` are
    // the files that count all the same. `passed` are the commands this gate run passed as
    // red on the base.
    const judge = (label, list, at, r, { base, blamed, passed }) => {
      const line = list[at];
      const { output } = r;
      const theirs = (why, more = {}) => {
        if (why) track.log(`${label}: ${why}`);
        return { line, output, failing: [], proven: false, ...more };
      };
      if (r.code >= NOT_COMPLETED) return theirs(`the run did not complete (exit ${r.code}), so the failure counts as the tasks'`);
      const failed = failingTests(output, cwd);
      const unread = failed.find((f) => f.unread);
      if (unread) return theirs(`the list of failed tests has the line ${unread.name}, which names no file of the checkout, so the failure counts as the tasks'`);
      const runsOf = (tests) => [...new Set(tests.map((f) => f.file))].map((file) => ({ file, how: oneFile(line, file, cwd) }));
      let runs = runsOf(failed);
      // A script can be red for more than the tests it runs: only its own list says for what.
      if (runs.some((x) => x.how?.listed)) {
        runs = runsOf(failed.filter((f) => f.listed));
        if (!runs.length) return theirs("the script lists no failed test file, so the failure counts as the tasks'");
      }
      if (!runs.length) return theirs();
      const cannot = runs.find((r) => r.how === null);
      if (cannot) return theirs(`cannot run ${cannot.file || "a failed test"} alone, so the failure counts as the tasks'`);
      const head = git(["rev-parse", "HEAD"], { cwd }).trim();
      const alone = holdAloneSync(heavy, line, list.slice(0, at + 1), (holder) => track.log(`${label}: ${waitingLine(holder)}`));
      const earlierRed = () => {
        for (const l of list.slice(0, at)) {
          const ran = runTee(l, cwd, alone.env);
          if (ran.code !== 0 && !passed.has(l)) return { line: l, output: ran.output };
        }
        return null;
      };
      try {
        const red = [];
        for (const { file, how } of runs) {
          track.log(`${label}: running ${file} again alone`);
          const r = runFile(how, file, alone.env);
          if (r.code !== 0) {
            red.push({ file, how, r });
            continue;
          }
          // node --test puts a test where test() was called, which may be a file that runs none:
          // green alone counts when that run passed the tests that failed.
          const ofFile = failed.filter((f) => f.file === file && f.name !== null);
          const ran = passedTests(r.output);
          const missed = how.listed ? undefined : ofFile.find((f) => !ran.has(f.name));
          if (missed) return theirs(`${file} is green alone, but that run passed no test named ${missed.name}, so the failure counts as the tasks'`, { failing: ofFile.map(testLine) });
          notTheirs(label, file, "green alone");
        }
        if (!red.length) return null;
        const names = red.map((x) => x.file);
        const on = base ?? root;
        const key = (x) => [on, line, x.file].join("\n");
        if (base === null) for (const x of red) onBase.set(key(x), x.r);
        const unseen = red.filter((x) => !onBase.has(key(x)));
        if (unseen.length) {
          track.log(`${label}: running ${someIds(names)} on ${work} ${short(on)}`);
          let stuck = null;
          try {
            if (gitTry(["checkout", "--quiet", "--force", "--detach", on], { cwd }).code !== 0) stuck = "the lane could not be checked out there";
            else {
              const early = earlierRed();
              if (early !== null) stuck = `the earlier command ${early.line} is red there`;
            }
            // A test file the base does not have cannot be red there.
            if (stuck === null) for (const x of unseen) onBase.set(key(x), isFile(cwd, x.file) ? runFile(x.how, x.file, alone.env) : { code: 0, output: "" });
          } finally {
            git(["checkout", "--quiet", "--force", "--detach", head], { cwd });
          }
          if (stuck !== null) return theirs(`cannot tell whether ${someIds(names)} is red on ${work} ${short(on)} too: ${stuck}`, { failing: names });
        }
        const failing = [];
        let proven = true;
        for (const x of red) {
          const there = onBase.get(key(x));
          if (there.code >= NOT_COMPLETED) {
            track.log(`${label}: cannot tell whether ${x.file} is red on ${work} ${short(on)} too: the run there did not complete (exit ${there.code})`);
            proven = false;
            failing.push(x.file);
          } else if (x.r.code >= NOT_COMPLETED) {
            track.log(`${label}: ${x.file} did not complete alone (exit ${x.r.code}), so the failure counts as the tasks'`);
            failing.push(x.file);
          } else if (there.code === 0 || blamed.includes(x.file)) failing.push(x.file);
          else {
            const fresh = newFailures(failingTests(x.r.output, cwd), failingTests(there.output, cwd));
            if (fresh?.length) failing.push(...fresh.map(testLine));
            else {
              notTheirs(label, x.file, `red on ${work} ${short(on)} too`);
              passed.add(line);
            }
          }
        }
        if (failing.length) return theirs(null, { failing, proven });
        // The commands that follow find the output of the earlier ones on this commit.
        if (unseen.length && at < list.length - 1) {
          const again = earlierRed();
          if (again !== null) return theirs(`the earlier command ${again.line} is red when run again`, again);
        }
        return null;
      } finally {
        alone.release();
      }
    };
    // One gate run, logged with its start, its end and the step that was red. `label` names
    // the run, `ids` the tasks it decides and `base` the commit under them, null for a run
    // without any, with the test files `blamed` (judge). null when it is green or red only for
    // what is not the tasks', else `{ message, line, said, output, failing, proven }`.
    const gate = (label, ids, commands = project.gate, base = root, blamed = []) => {
      const from = Date.now();
      const before = out.notTheirs.length;
      track.log(`${label} start: ${ids.join(", ") || "no task"}`);
      track.now(`bundle ${label}:`, ids);
      const list = commands.map((command) => expandCommand(command, ctx.lane.name, work));
      const passed = new Set();
      for (const [at, line] of list.entries()) {
        const held = holdSync(heavy, line);
        let r;
        try {
          r = runTee(line, cwd, held.env);
        } finally {
          held.release();
        }
        if (r.code === 0) continue;
        const red = judge(label, list, at, r, { base, blamed, passed });
        if (red === null) continue;
        const message = `command failed: ${red.line}${red.failing.length ? ` (${someIds(red.failing)})` : ""}`;
        track.log(`${label} red in ${seconds(from)}: ${message}`);
        // The last lines of an output may not name the tests that failed.
        const said = [...failingTests(red.output, cwd).map(testLine).sort(), messageOf(red.output)].join("\n");
        return { message, line: red.line, said, output: red.output, failing: red.failing, proven: red.proven };
      }
      const other = out.notTheirs.slice(before).map((n) => n.file);
      track.log(`${label} green in ${seconds(from)}${other.length ? `, not counting ${someIds(other)}` : ""}`);
      return null;
    };
    // The red runs that said something: `{ ids, line, said }`. Two of them that said the same
    // and share no task are the gate's environment (SPEC 7.3): `environment` is then why each
    // undecided task stays in review.
    const reds = [];
    let environment = null;
    // The tasks that are red alone, sent back when the bundle knows it is not its environment.
    const suspects = [];
    const sameRed = (failure, merged) => {
      if (failure.proven || failure.said === "") return;
      const ids = merged.map((r) => r.stem);
      const other = reds.find((r) => r.line === failure.line && r.said === failure.said && !ids.some((id) => r.ids.includes(id)));
      reds.push({ ids, line: failure.line, said: failure.said });
      if (!other) return;
      const question = storeWrite("ask about the gate", "the question about the gate was not raised and nothing was pushed; run lk bundle again", () => askEnvironment(ctx, failure, [other.ids, ids]));
      environment = `the gate failed the same way for tasks that share nothing, so it is the gate's environment and not a task: see ${question}`;
      track.log(`stops splitting: ${failure.message} said the same for ${other.ids.join(", ")} and for ${ids.join(", ")}; asked as ${question}`);
    };
    // Takes what it can of `tasks` on top of `from` and returns the commit that has it. A red
    // gate splits the tasks at a point in their order; a task that is red alone is sent back.
    const settle = (from, tasks) => {
      if (environment !== null) {
        for (const rec of tasks) if (!gone.has(rec.stem)) leave(rec, environment);
        return from;
      }
      const { tip, merged } = mergeOnto(from, tasks);
      if (!merged.length) return from;
      const key = [...accepted, ...merged].map((r) => r.stem).join(" ");
      let failure = red.get(key);
      if (!red.has(key)) {
        if (out.gates >= maxGates) {
          for (const rec of merged) leave(rec, `the bundle used its ${maxGates} gate run(s) (bundle.maxGates); run lk bundle again`);
          return from;
        }
        out.gates += 1;
        failure = gate(`gate ${out.gates}/${maxGates}`, merged.map((r) => r.stem));
        if (failure === null) {
          accepted.push(...merged);
          return tip;
        }
        red.set(key, failure);
        sameRed(failure, merged);
        if (environment !== null) {
          for (const rec of merged) leave(rec, environment);
          return from;
        }
      } else track.log(`not gated again, red before: ${key.split(" ").join(", ")}`);
      if (merged.length > 1) {
        const half = Math.ceil(merged.length / 2);
        track.log(`split ${names(merged)}: ${names(merged.slice(0, half))} first, then ${names(merged.slice(half))}`);
        return settle(settle(from, merged.slice(0, half)), merged.slice(half));
      }
      // A failure that the base was seen without needs no gate run on the base.
      if (!accepted.length && rootGreen === null && !failure.proven) {
        git(["checkout", "--quiet", "--detach", root], { cwd });
        // A test that is red here is the base's. One that the bundle counted as the task's,
        // not knowing, stops it: the task must not go back for it.
        rootGreen = gate(`gate on ${work} without any task`, [], project.gate, null, failure.failing) === null;
        if (!rootGreen) throw new Refused(`the gate fails on ${work}${root === start ? "" : ` with ${base} merged in`}, without any task of the bundle; nothing was pushed. Fix ${work} first`);
      }
      const why = `the gate failed with ${merged[0].stem} merged into ${work}${accepted.length ? ` after ${accepted.map((r) => r.stem).join(", ")}` : ""}; ${failure.message}`;
      if (failure.proven || failure.said === "") sendBack(merged[0], why);
      else {
        gone.add(merged[0].stem);
        suspects.push([merged[0], why]);
        track.log(`red alone ${merged[0].stem}: ${failure.message}`);
      }
      return from;
    };
    const tip = settle(root, ready.filter((r) => !gone.has(r.stem)));
    for (const [rec, why] of suspects) environment === null ? sendBack(rec, why) : leave(rec, environment);
    if (!accepted.length) {
      track.log(`nothing landed after ${out.gates} gate run(s)`);
      return out;
    }

    const ids = accepted.map((r) => r.stem);
    // The bundle commit on `onto`, a tip of the work branch: the gated tasks as one merge,
    // so each bundle is one commit on the first-parent line. { commit }, or { conflict }
    // when `onto` has commits the tasks do not merge with.
    const seal = (onto) => {
      git(["checkout", "--quiet", "--detach", onto], { cwd });
      const r = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `bundle: ${ids.join(", ")}`, tip], { cwd });
      return r.code === 0 ? { commit: git(["rev-parse", "HEAD"], { cwd }).trim() } : { conflict: conflicted(cwd, r.stderr) };
    };
    const first = seal(start);
    if (first.conflict) throw new Error(`the tasks of the bundle, merged onto ${short(start)}, do not merge into it: ${first.conflict}`);
    const { from, commit, ref, drop } = pushGated(ctx, cwd, out, { start, commit: first.commit, ids, seal, gate, track });
    track.log(`pushed ${short(commit)} to ${work}: ${ids.join(", ")} after ${out.gates} gate run(s)${out.incomingGates ? ` and ${out.incomingGates} after a move` : ""}`);
    out.commit = commit;
    // What a bundle that ends here leaves, and what lk reconcile --apply does about it: it
    // marks the tasks, deletes a review branch only with branches.deleteMerged (7.2), and
    // knows nothing of refs/wip.
    const stays = `their review branches stay on origin (lk reconcile --apply deletes them only with branches.deleteMerged, once the base branch holds them)${ref ? `, and so does ${ref}, which nothing deletes: git push origin :${ref} does` : ""}`;
    const aside = out.notTheirs.length ? `; red in the gate and not theirs: ${out.notTheirs.map((n) => `${n.file} (${n.why})`).join(", ")}` : "";
    for (const id of ids) {
      const unless = `the bundle ${short(commit)} is on ${work} without these tasks marked landed: ${ids.slice(ids.indexOf(id)).join(", ")}; lk reconcile --apply marks them; ${stays}`;
      storeWrite(`mark ${id} landed`, unless, () =>
        markDone(ctx.store, id, ctx.actor, { landed: true, commits: `${from}..${commit}`, note: `bundle ${short(commit)} of ${ids.length} task(s)${aside}`, user: ctx.machine.user }),
      );
      out.landed.push(id);
      const dropped = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
      if (dropped.code !== 0) out.warnings.push(`could not delete origin/review/${id}: ${dropped.stderr.trim()}`);
    }
    // After the tasks: a bundle that ends between the two leaves a ref, not tasks in review.
    drop();
    const after = ctx.machine.profile?.bundle?.after ?? [];
    const main = mainCheckout(project);
    if (after.length && main === null) out.warnings.push(`bundle.after: skipped, the project has no main checkout (${project.root} is the workspace folder)`);
    if (after.length && main !== null) {
      const began = Date.now();
      track.log(`after start: ${ids.join(", ")}`);
      track.now("bundle after:", ids);
      let failure = null;
      for (const line of after) {
        try {
          runCommands([line], main, ctx.lane.name, work, heavyOf(ctx));
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          failure = e.message;
          out.warnings.push(`bundle.after: ${failure}`);
          break;
        }
      }
      track.log(failure === null ? `after done in ${seconds(began)}` : `after failed in ${seconds(began)}: ${failure}`);
    }
    return out;
  } catch (e) {
    track.log(`stopped: ${String(e?.message ?? e).split("\n")[0]}`);
    throw e;
  } finally {
    track.end();
    gitTry(["merge", "--abort"], { cwd });
    gitTry(["reset", "--quiet", "--hard"], { cwd });
    if (shaOf(cwd, `refs/remotes/origin/${work}`) !== null) gitTry(["checkout", "--quiet", "-B", `lane/${ctx.lane.name}`, `origin/${work}`], { cwd });
    release();
  }
}
