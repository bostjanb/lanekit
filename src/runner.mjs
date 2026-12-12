import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activityWrites, setActivity, stageActivity } from "./activity.mjs";
import { agentAdapter, DEFAULT_AGENT } from "./agents/index.mjs";
import { blockTask } from "./commands/block.mjs";
import { down } from "./commands/down.mjs";
import { markDone, readResultFile } from "./commands/done.mjs";
import { reopen } from "./commands/reject.mjs";
import { StackRefused, startLane } from "./commands/start.mjs";
import { pausedNow, writeControl } from "./control.mjs";
import { compareTasks, eligibleTasks, lostBases, passedTip, stackOf, stackedTake, workerReview } from "./eligibility.mjs";
import { Refused } from "./errors.mjs";
import { Stopped, checkpoint, exec, live } from "./exec.mjs";
import { git, gitTry } from "./git.mjs";
import { claimedTasks, laneBusy, machineClaims, ownCheckout, workerLane } from "./lanes.mjs";
import { appendLog as appendItemLog, asList, getRecord, logLines, saveOne } from "./items.mjs";
import { run as reconcile } from "./commands/reconcile.mjs";
import { run as parkTask } from "./commands/park.mjs";
import { appendLog, readJournal, readLaneState, runFiles, writeJournal } from "./journal.mjs";
import { bootId, startOf, takeLock, tryLock } from "./lock.mjs";
import { readActive } from "./machine-state.mjs";
import { hostView, notWorked, pauseOf, startDecision } from "./portfolio.mjs";
import { createIdleTask, idleGapCandidates, openIdleTask } from "./idle-work.mjs";
import { writeStatusPage } from "./status-page.mjs";
import { createStore } from "./store.mjs";
import { resolveModel } from "./tiers.mjs";
import { shortOf } from "./resources.mjs";
import { expandCommand } from "./shell.mjs";
import { agentEnv, heavyOf, hold, holdAlone, namedLock } from "./heavy.mjs";
import { FULL_SET, profileRefusal } from "./profile.mjs";
import { bundleNow, failingTests, newFailures, reviewTips, storeLockName, survey, testLine } from "./bundle.mjs";
import { waitingLine } from "./lock.mjs";
import { recordPrecheck } from "./commands/precheck.mjs";
import { tailOf } from "./precheck.mjs";

const DEFAULT_IMPLEMENT = `You are working in the lane {lane}, on a checkout of origin/{target}. Implement the work item below completely.
Commit your work in this checkout with conventional commit messages and leave the working tree clean. Do not push and do not edit the item file.
{findings}
When you are done, write the outcome file as JSON: {"status": "done", "summary": "..."}.
If you cannot go on without a human decision, write {"status": "blocked", "question": "..."} instead.
Outcome file: {outcome}
Write what you did as a result file too, in the format that lk agent-guide describes (sections built, checks, proven, gaps, questions, attack, unverified). Result file: {result}

Work item {id}:

{item}
`;

// How many open tasks wait on this one, directly or through other open tasks.
export function unblocks(state, id) {
  const open = state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "open" && r.stem !== id);
  const freed = new Set();
  const todo = [id];
  while (todo.length) {
    const on = todo.pop();
    for (const r of open) {
      if (freed.has(r.stem) || !asList(r.fm.depends_on).includes(on)) continue;
      freed.add(r.stem);
      todo.push(r.stem);
    }
  }
  return freed.size;
}

// What the worker may take in a lane of `kind`, in the order it takes it (SPEC 8.3): an
// eligible task of an active plan, or of no plan, that has a model and fits the profile;
// by priority, and within one priority the task that unblocks the most open tasks first.
// When there is none, the tasks it may take stacked on reviewed work.
export function workerTasks(ctx, state, kind, log = () => {}) {
  const plain = takeable(ctx, state, eligibleTasks(state, kind), log);
  return plain.length ? plain : stackable(ctx, state, kind, log).map((s) => s.rec);
}

function takeable(ctx, state, tasks, log) {
  const { project, machine } = ctx;
  const freed = new Map();
  const count = (r) => freed.get(r.stem) ?? freed.set(r.stem, unblocks(state, r.stem)).get(r.stem);
  return tasks
    .filter((r) => {
      if (ctx.scope?.plans && !ctx.scope.plans.has(r.fm.plan)) return false;
      const plan = state.byId.get(r.fm.plan);
      if (plan?.fm.kind === "plan" && plan.fm.state !== "active") return false;
      const { model, why } = resolveModel(project, r);
      const refusal = model === null ? why : profileRefusal(project, machine.profile, r);
      if (refusal !== null) log(`not starting ${r.stem}: ${refusal}`);
      return refusal === null;
    })
    .sort((a, b) => Number(a.fm.priority ?? 50) - Number(b.fm.priority ?? 50) || count(b) - count(a));
}

// On how many tasks in review the worker may stack a task in this lane (SPEC 8.3): the
// project's bundle.maxStack. 0, and so never, until the project sets it (a bundle is what
// lands a stacked task after the tasks under it), and in the project's own checkout.
const maxStack = (ctx) => (ctx.lane && ownCheckout(ctx.lane) ? 0 : (ctx.project.bundle?.maxStack ?? 0));

// The stacked takes this machine gave up for a project (SPEC 8.3), kept in
// runs/<project>/no-stack.json: each is the task with the tasks under it, every one at the
// commit its review passed. While nothing of that moves the take would fail the same way,
// so it is not tried, and not logged, again.
const stackMark = (state, rec, bases) => [rec.stem, ...stackOf(state, bases).map((id) => `${id}@${passedTip(state.byId.get(id))}`)].join(" ");
const givenFile = (ctx) => path.join(runFiles(ctx.home, ctx.project.project, "-").dir, "no-stack.json");

function givenUp(ctx) {
  try {
    const { given } = JSON.parse(fs.readFileSync(givenFile(ctx), "utf8"));
    return new Set(Array.isArray(given) ? given.filter((mark) => typeof mark === "string") : []);
  } catch {
    return new Set();
  }
}

// Adds one, in place of an older one of the same task; those of tasks no longer open go.
// A file that cannot be written is one warning in the lane log: the take is then tried, and
// logged, again at the next tick.
function giveUp(t, state, mark) {
  const { ctx } = t;
  const file = givenFile(ctx);
  const of = (m) => m.split(" ")[0];
  const kept = [...givenUp(ctx)].filter((m) => of(m) !== of(mark) && state.byId.get(of(m))?.fm.state === "open");
  try {
    writeJournal(file, { given: [...kept, mark] });
  } catch (e) {
    fs.rmSync(`${file}.tmp-${process.pid}`, { force: true });
    t.log(`warning: could not write ${file}, so this take is tried again at the next tick: ${e.message.split("\n")[0]}`);
  }
}

// The tasks the worker may take stacked in a lane of `kind`, each with the tasks it is
// stacked on, in the order of workerTasks (SPEC 8.3). From the store alone: whether the
// review branches are where the reviews passed shows at the take.
function stackable(ctx, state, kind, log) {
  const max = maxStack(ctx);
  if (!max) return [];
  const given = givenUp(ctx);
  const stacks = new Map();
  const open = state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "open").sort((a, b) => compareTasks(state, a, b));
  for (const rec of open) {
    const bases = stackedTake(state, rec, kind, max);
    if (bases && !given.has(stackMark(state, rec, bases))) stacks.set(rec.stem, bases);
  }
  return takeable(ctx, state, open.filter((r) => stacks.has(r.stem)), log).map((rec) => ({ rec, bases: stacks.get(rec.stem) }));
}

// A lane that is the project's own checkout is shared with its owner, so it is a dev lane.
export const laneKind = (lane) => (ownCheckout(lane) ? "dev" : (lane.kind ?? "dev"));

function fill(template, vars) {
  return template.replace(/\{(id|item|lane|target|outcome|result|findings)\}/g, (_, k) => vars[k]);
}

const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const tailLines = (text, n) => text.split("\n").slice(-n).join("\n").trim();
const wipRef = (t, id) => `refs/wip/${t.ctx.machine.machine}/${t.ctx.lane.name}/${id}`;
const lanGit = (t, args) => git(args, { cwd: t.ctx.lane.path });
const lanTry = (t, args) => gitTry(args, { cwd: t.ctx.lane.path });

function originSha(t) {
  return lanGit(t, ["rev-parse", `refs/remotes/origin/${t.target}`]).trim();
}

function save(t, j) {
  writeJournal(t.files.journal, j);
}

function dropJournal(t) {
  fs.rmSync(t.files.journal, { force: true });
  fs.rmSync(t.files.outcome, { force: true });
  fs.rmSync(t.files.result, { force: true });
}

function resetLane(t) {
  const branch = ownCheckout(t.ctx.lane) ? t.target : `lane/${t.ctx.lane.name}`;
  lanGit(t, ["checkout", "--quiet", "-B", branch, `origin/${t.target}`]);
  lanGit(t, ["reset", "--quiet", "--hard"]);
  lanGit(t, ["clean", "-fdq"]);
}

function healLane(t) {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const p = lanGit(t, ["rev-parse", "--git-path", dir]).trim();
    if (fs.existsSync(path.resolve(t.ctx.lane.path, p))) lanTry(t, ["rebase", "--abort"]);
  }
}

function hasWork(t) {
  if (lanGit(t, ["status", "--porcelain"]).trim() !== "") return true;
  return Number(lanGit(t, ["rev-list", "--count", `origin/${t.target}..HEAD`]).trim()) > 0;
}

function commitWip(t, j) {
  if (lanGit(t, ["status", "--porcelain"]).trim() === "") return;
  lanGit(t, ["add", "-A"]);
  lanGit(t, ["commit", "--quiet", "--no-verify", "-m", `wip(${j.id}): parked by the runner`]);
}

function park(t, j) {
  if (hasWork(t)) {
    commitWip(t, j);
    const ref = wipRef(t, j.id);
    const pushed = lanTry(t, ["push", "--force", "origin", `HEAD:${ref}`]);
    if (pushed.code !== 0) throw new Refused(`could not push ${ref}, lane left as it is: ${pushed.stderr.trim()}`);
    t.log(`parked ${j.id} at ${ref}`);
  }
  resetLane(t);
  dropJournal(t);
}

function blockAndPark(t, j, question) {
  const note = hasWork(t) ? `\n\nWork is parked at ${wipRef(t, j.id)}.` : "";
  t.stage("idle");
  blockTask(t.ctx.store, j.id, `${question}${note}`, "user");
  park(t, j);
  return ended(t, j, "needs-input");
}

// The end of a task in this lane. Tasks in a row that end in needs-input are counted; at
// run.stopAfterFailures the machine is paused until lk resume (SPEC 8.11).
function ended(t, j, how) {
  const { store, machine } = t.ctx;
  const failures = how === "needs-input" ? readLaneState(t.files.lane).failures + 1 : 0;
  const max = t.run.stopAfterFailures;
  j.ended = how;
  if (max !== null && failures >= max) {
    const reason = `stopAfterFailures: ${failures} tasks in a row ended in needs-input, the last ${j.id}`;
    t.stage(`paused: ${reason}`);
    writeControl(store, machine.machine, { pausedUntil: null, reason }, `pause(${machine.machine}): stopAfterFailures`);
    t.log(`paused until resumed: ${reason}`);
    writeJournal(t.files.lane, { failures: 0 });
  } else writeJournal(t.files.lane, { failures });
  return "done";
}

// The agent ran lk block itself: the item waits for an answer. Park the work and move on;
// the question is the agent's.
function blockedByAgent(t, j) {
  if (itemRecord(t, j.id)?.fm.state !== "needs-input") return null;
  t.log(`${j.id} was moved to needs-input by the agent`);
  park(t, j);
  t.activity("idle");
  return ended(t, j, "needs-input");
}

function fail(t, j, message) {
  j.attempts += 1;
  j.lastError = message;
  t.log(`attempt ${j.attempts}/${t.run.attempts} failed: ${message}`);
  if (j.attempts >= t.run.attempts) return blockAndPark(t, j, `${message} (gave up after ${j.attempts} attempts)`);
  save(t, j);
  return "stop";
}

function newSession(t, j) {
  j.sessionId = t.agent.newSession();
  j.sessionStarted = false;
  j.resumedAtLimit = false;
}

function fixRound(t, j, findings, why) {
  j.round += 1;
  if (j.round > t.run.reviewRounds) {
    return blockAndPark(t, j, `${why}; still failing after ${t.run.reviewRounds} fix round(s):\n${findings.join("\n")}`);
  }
  j.findings = findings;
  j.phase = "implement";
  j.attempts = 0;
  j.lastError = null;
  newSession(t, j);
  save(t, j);
  return "next";
}

function readResult(t) {
  return fs.existsSync(t.files.result) ? readResultFile(t.files.result) : undefined;
}

function readOutcome(t) {
  try {
    const json = JSON.parse(fs.readFileSync(t.files.outcome, "utf8"));
    return json !== null && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

async function runAgent(t, j, { model, prompt }) {
  const { lane, machine } = t.ctx;
  fs.rmSync(t.files.outcome, { force: true });
  const resume = j.sessionStarted;
  if (!resume) {
    j.sessionStarted = true;
    j.sessions.push(j.sessionId);
  }
  if (!j.models.includes(model)) j.models.push(model);
  save(t, j);
  const prefix = [];
  if (j.bodyChanged) prefix.push("Note: the item text changed since the last run; read it again below.");
  if (resume && j.resumedAtLimit) prefix.push("Note: you stopped at the turn limit. Continue the work and finish it.");
  if (j.attempts > 0 && j.lastError) prefix.push(`Note: the previous run failed: ${j.lastError}`);
  if (j.stack) prefix.push(`Note: this lane was cut from the review ${j.stack.on.length === 1 ? "branch" : "branches"} of ${j.stack.on.join(", ")}, not from origin/${t.target}: the work of ${j.id} is the commits after ${j.stack.at.slice(0, 7)}. Do not rebase the lane.`);
  const text = prefix.length ? `${prefix.join("\n")}\n\n${prompt}` : prompt;
  const { argv } = t.agent.command({
    bin: machine.runner.bin ?? t.agent.defaultBin,
    session: j.sessionId,
    resume,
    prompt: text,
    model,
    maxTurns: t.run.maxTurns,
  });
  t.log(`agent ${resume ? "resume" : "start"} session=${j.sessionId} model=${model}`);
  const env = agentEnv(heavyOf(t.ctx), path.join(t.files.dir, `${lane.name}.shim`), { ...process.env, ...t.ctx.env }, { envFile: t.agent.envFile });
  const r = await exec([...t.wrap, ...argv], { cwd: lane.path, env });
  const c = t.agent.classify(r);
  appendLog(t.files.log, `agent exit ${r.code}${c.summary ? `: ${c.summary}` : ""}${r.stderr ? `\n${r.stderr}` : ""}`);
  j.turns += c.turns;
  j.cost += c.cost;
  j.costReported = Boolean(j.costReported) || c.costReported;
  j.bodyChanged = false;
  if (resume && c.lostSession) newSession(t, j);
  save(t, j);
  const wip = lanTry(t, ["push", "--force", "origin", `HEAD:${wipRef(t, j.id)}`]);
  if (wip.code !== 0) t.log(`wip push failed: ${wip.stderr.trim()}`);
  return { failed: !c.ok, errorText: c.errorText, code: r.code, limit: c.limit, turnLimit: c.turnLimit === true, retryAt: c.retryAt };
}

function pauseForLimit(t, res) {
  const until = res.retryAt ?? new Date(Date.now() + t.ctx.machine.runner.limitSleepSec * 1000).toISOString();
  t.stage("paused: limit");
  writeControl(t.ctx.store, t.ctx.machine.machine, { pausedUntil: until, reason: "limit" }, `pause(${t.ctx.machine.machine}): limit`);
  t.log(`usage limit, paused until ${until}`);
  return "stop";
}

function describeFailure(res) {
  return `agent exited ${res.code}: ${res.errorText.trim().slice(0, 300) || "no output"}`;
}

function itemRecord(t, id) {
  return t.ctx.store.load().byId.get(id);
}

function promptFor(t, j, file, fallback) {
  const rec = itemRecord(t, j.id);
  const template = file ? fs.readFileSync(path.resolve(t.ctx.project.agentsDir ?? t.ctx.lane.path, file), "utf8") : fallback;
  const findings = j.findings.length ? `Fix these findings from the last review:\n${j.findings.map((f) => `- ${f}`).join("\n")}\n` : "";
  return {
    rec,
    prompt: fill(template, {
      id: j.id,
      item: fs.readFileSync(path.join(t.ctx.store.dir, rec.file), "utf8"),
      lane: t.ctx.lane.name,
      target: t.target,
      outcome: t.files.outcome,
      result: t.files.result,
      findings,
    }),
  };
}

async function implement(t, j) {
  let built;
  try {
    built = promptFor(t, j, t.run.implementPrompt, DEFAULT_IMPLEMENT);
  } catch (e) {
    return fail(t, j, `cannot read the implement prompt: ${e.message}`);
  }
  const { model, why } = resolveModel(t.ctx.project, built.rec);
  if (!model) return fail(t, j, why);
  fs.rmSync(t.files.result, { force: true });
  const res = await runAgent(t, j, { model, prompt: built.prompt });
  if (res.limit) return pauseForLimit(t, res);
  const asked = blockedByAgent(t, j);
  if (asked) return asked;
  const out = readOutcome(t);
  if (res.turnLimit && !["done", "blocked"].includes(out?.status)) {
    if (!j.resumedAtLimit && lanGit(t, ["status", "--porcelain"]).trim() !== "") {
      j.resumedAtLimit = true;
      save(t, j);
      t.log(`${j.id} stopped at the turn limit; resuming the session once`);
      return "next";
    }
    return blockAndPark(t, j, `the agent stopped at the turn limit ${j.resumedAtLimit ? "again after one resume" : "with a clean tree"}`);
  }
  if (res.failed) return fail(t, j, describeFailure(res));
  if (out?.status === "blocked") {
    return blockAndPark(t, j, String(out.question ?? out.summary ?? "the agent reported it is blocked"));
  }
  if (out?.status !== "done") return fail(t, j, "the agent wrote no valid outcome file");
  try {
    readResult(t);
  } catch (e) {
    return fail(t, j, `the result file is invalid: ${e.message}`);
  }
  if (Number(lanGit(t, ["rev-list", "--count", `${j.base}..HEAD`]).trim()) === 0) {
    return fail(t, j, "the agent reported done but the lane has no commits");
  }
  if (lanGit(t, ["status", "--porcelain"]).trim() !== "") return fail(t, j, "the agent left uncommitted changes");
  j.phase = "review";
  j.findings = [];
  j.attempts = 0;
  j.lastError = null;
  newSession(t, j);
  save(t, j);
  return "next";
}

async function review(t, j) {
  if (!t.run.reviewPrompt) {
    j.phase = "gate";
    j.verdict = "skipped";
    save(t, j);
    return "next";
  }
  let built;
  try {
    built = promptFor(t, j, t.run.reviewPrompt, null);
  } catch (e) {
    return fail(t, j, `cannot read the review prompt: ${e.message}`);
  }
  const resolved = resolveModel(t.ctx.project, built.rec);
  const model = t.run.reviewModel ?? resolved.model;
  if (!model) return fail(t, j, resolved.why);
  const res = await runAgent(t, j, { model, prompt: built.prompt });
  if (res.limit) return pauseForLimit(t, res);
  const asked = blockedByAgent(t, j);
  if (asked) return asked;
  if (res.failed) return fail(t, j, describeFailure(res));
  const out = readOutcome(t);
  if (!["pass", "fix", "block"].includes(out?.verdict)) return fail(t, j, "the reviewer wrote no valid outcome file");
  const findings = Array.isArray(out.findings) ? out.findings.map(String) : [];
  j.verdict = out.verdict;
  if (out.verdict === "pass") {
    j.phase = "gate";
    j.attempts = 0;
    j.lastError = null;
    save(t, j);
    return "next";
  }
  if (out.verdict === "block") return blockAndPark(t, j, `review blocked the item:\n${findings.join("\n") || "no findings given"}`);
  return fixRound(t, j, findings.length ? findings : ["the reviewer asked for a fix without findings"], "review asked for a fix");
}

const PRECHECK_ROUNDS = 2;
// From this exit code up a command did not run to its own end: the shell could not run it
// (126, 127) or a signal ended it (128 and up).
const NOT_COMPLETED = 126;

async function execLine(t, line, merge = false, alone = null) {
  const held = alone ? { env: alone.env, release: () => {} } : await hold(heavyOf(t.ctx), line, { onWait: (holder) => t.log(waitingLine(holder)), between: checkpoint });
  try {
    return await exec([...t.wrap, "sh", "-c", merge ? `exec 2>&1; ${line}` : line], { cwd: t.ctx.lane.path, env: { ...held.env, ...t.ctx.env } });
  } finally {
    held.release();
  }
}

// A line in the item's ## Log from the runner. With `once`, a note the log already holds is
// not written again. The journal's hash of the item text follows the note, so the next
// prompt does not call the runner's own line a change of the item text.
function noteTask(t, j, text, { once = false } = {}) {
  t.log(text);
  try {
    if (once && logLines(itemRecord(t, j.id)?.body).some((l) => l.endsWith(`: ${text}`))) return;
    const line = `- ${new Date().toISOString().slice(0, 10)} ${t.ctx.actor}: ${text}`;
    let before;
    let after;
    t.ctx.store.write((state) => {
      const rec = getRecord(state, j.id);
      before = rec.body;
      after = appendItemLog(rec.body, line);
      return saveOne(state, { ...rec, body: after }, `note(${j.id}): ${text.length > 60 ? `${text.slice(0, 57)}...` : text}`);
    });
    if (hash(before) === j.bodyHash) {
      j.bodyHash = hash(after);
      save(t, j);
    }
  } catch (e) {
    t.log(`note on ${j.id} failed: ${e.message.split("\n")[0]}`);
  }
}

// Back to the task's commits after a run on the base, and first thing in the next tick after
// a runner killed there. A stop or park comes through the finally of runOnBase, so it is
// back already.
function backFromBase(t, j) {
  if (!j.onBase) return;
  lanGit(t, ["checkout", "--quiet", "--force", j.onBase]);
  delete j.onBase;
  save(t, j);
}

// Runs `run` with the lane checked out, detached and forced, at the base, and goes back to
// the task's commits. null when the lane could not be checked out there.
async function runOnBase(t, j, run) {
  const head = lanGit(t, ["rev-parse", "HEAD"]).trim();
  j.onBase = lanTry(t, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || head;
  save(t, j);
  const out = lanTry(t, ["checkout", "--quiet", "--force", "--detach", j.base]);
  if (out.code !== 0) {
    t.log(`could not check out the base ${j.base.slice(0, 7)}: ${out.stderr.trim().split("\n")[0]}`);
    if (lanGit(t, ["rev-parse", "HEAD"]).trim() !== head) backFromBase(t, j);
    else {
      // git moves HEAD last: the lane is still at the task's commits, the tree may not be.
      lanTry(t, ["checkout", "--quiet", "--force", j.onBase]);
      delete j.onBase;
      save(t, j);
    }
    return null;
  }
  try {
    return await run();
  } finally {
    backFromBase(t, j);
  }
}

// The failures a task adds to a command that is red on its base too, as the text of a finding:
// each by name, with what the output says of it.
const NEW_SHOWN = 10;
const DETAIL_LINES = 40;
function newText({ fresh, base }) {
  const shown = fresh.slice(0, NEW_SHOWN).map((f) => `- ${testLine(f)}${f.detail ? `\n${f.detail.split("\n").slice(0, DETAIL_LINES).join("\n")}` : ""}`);
  const more = fresh.length > NEW_SHOWN ? `\nand ${fresh.length - NEW_SHOWN} more` : "";
  return `The command is red on the base ${base} too. These failures are new with the task:\n${shown.join("\n")}${more}`;
}

const markOf = (what, line) => (what === "gate" ? line : `${what} ${line}`);

// A red command, entry `at` of the precheck or gate list `lines` (SPEC 8.4). `before` are the
// commands of the list run before this one's (the precheck commands, for a gate command).
// Returns null when the task goes on, or the failure that is the task's: `{ line, r }`, with
// `{ fresh, base }` when the command is red on the base too and these failures are new.
async function redAgain(t, j, what, lines, at, merge, before = []) {
  const line = lines[at];
  const own = { what, line, merge };
  const earlier = [...before, ...lines.slice(0, at).map((l) => ({ what, line: l, merge }))];
  t.log(`${what} failed: ${line}; running it again alone under the heavy lock`);
  const alone = await holdAlone(heavyOf(t.ctx), line, {
    onWait: (holder) => t.log(waitingLine(holder)),
    between: checkpoint,
    named: [...earlier, own].map((e) => namedLock(e.line)).filter(Boolean),
  });
  const run = async (how, e) => {
    const r = await execLine(t, e.line, e.merge, alone);
    appendLog(t.files.log, `${e.what} ${how} ${e.line} -> ${r.code}\n${r.stdout}${r.stderr}`);
    return r;
  };
  // An earlier command that this gate run passed as red on the base is red in these runs too.
  const passed = (e) => (j.redOnBase ?? []).includes(markOf(e.what, e.line));
  try {
    const again = await run("alone", own);
    if (again.code === 0) {
      noteTask(t, j, `${what} command passed when run again alone, after failing beside other work: ${line}`);
      return null;
    }
    const mine = { line, r: again };
    if (!j.base) return mine;
    const short = j.base.slice(0, 7);
    const cannotTell = (why) => {
      t.log(`${what}: cannot tell whether ${line} fails on the base ${short} too, so the failure stays the task's: ${why}`);
      return mine;
    };
    let note = `${what} command fails on the base ${short} too, so it is not the task's and was passed: ${line}`;
    if (lanGit(t, ["rev-parse", "HEAD"]).trim() === j.base) {
      // No commit of the task is left on the base: the run alone was a run on the base.
      if (again.code >= NOT_COMPLETED) return cannotTell(`the run did not complete (exit ${again.code})`);
      note = `${what} command fails on the base ${short}, and the task has no commits of its own on it, so it is not the task's and was passed: ${line}`;
    } else {
      // The commands before it run on the base first: the base's output for it to read, not
      // what the task's commits left in the tree.
      const base = await runOnBase(t, j, async () => {
        for (const e of earlier) {
          const r = await run(`on base ${short}`, e);
          if (r.code !== 0 && !passed(e)) return { earlier: e.line, code: r.code };
        }
        return run(`on base ${short}`, own);
      });
      if (base === null) return cannotTell("the lane could not be checked out at the base");
      // Back on the task's commits the tree holds the base's output of the earlier commands:
      // they run again, for the commands that follow or for the agent of the fix round.
      let broken = null;
      for (const e of earlier) {
        const r = await run("again after the base", e);
        if (r.code === 0 || passed(e)) continue;
        t.log(`${e.what} failed when run again after the base: ${e.line}`);
        broken = { line: e.line, r };
        break;
      }
      if (base.earlier !== undefined) return cannotTell(`the earlier command ${base.earlier} is red on the base (exit ${base.code})`);
      if (base.code >= NOT_COMPLETED) return cannotTell(`the run on the base did not complete (exit ${base.code})`);
      if (base.code === 0) return mine;
      const named = (r) => failingTests(`${r.stdout}\n${r.stderr}`, t.ctx.lane.path);
      const fresh = newFailures(named(again), named(base)) ?? [];
      if (fresh.length) {
        t.log(`${what} command fails on the base ${short} too, and the task adds ${fresh.length} failure(s): ${fresh.map(testLine).join("; ")}`);
        return { ...mine, fresh, base: short };
      }
      // Red on the base too. An earlier command that is red now is a failure as any.
      if (broken) return broken;
    }
    noteTask(t, j, note, { once: true });
    j.redOnBase = [...(j.redOnBase ?? []), markOf(what, line)];
    save(t, j);
    return null;
  } finally {
    alone.release();
  }
}

async function precheck(t, j) {
  if (t.ctx.project.precheck.length) t.activity(PRECHECKING(j.id));
  const lines = t.ctx.project.precheck.map((command) => expandCommand(command, t.ctx.lane.name, t.target));
  for (const [at, line] of lines.entries()) {
    const r = await execLine(t, line, true);
    appendLog(t.files.log, `precheck ${line} -> ${r.code}\n${r.stdout}`);
    if (r.code === 0) continue;
    const red = await redAgain(t, j, "precheck", lines, at, true);
    if (red === null) continue;
    const said = red.fresh ? newText(red) : tailOf(red.r.stdout);
    const finding = `precheck failed: ${red.line}${said ? `\n${said}` : ""}`;
    j.precheckRounds = (j.precheckRounds ?? 0) + 1;
    if (j.precheckRounds > PRECHECK_ROUNDS) return blockAndPark(t, j, `${finding}\n(gave up after ${PRECHECK_ROUNDS} fix rounds)`);
    j.findings = [finding];
    j.phase = "implement";
    j.attempts = 0;
    j.lastError = null;
    newSession(t, j);
    save(t, j);
    return "next";
  }
  if (t.ctx.project.precheck.length && t.run.gate) t.stage(`gate ${j.id}`);
  if (t.ctx.project.precheck.length) recordPrecheck(t.ctx.store, j.id, lanGit(t, ["rev-parse", "HEAD"]).trim());
  return null;
}

const redOnBaseMark = (j) => `red on base ${j.base.slice(0, 7)}: ${j.redOnBase.join("; ")}`;

async function gate(t, j) {
  lanGit(t, ["fetch", "--quiet", "origin"]);
  // A lane the worker cut from review branches is not rebased: the copies of those commits
  // would no longer be the ones the bundle lands first (SPEC 8.4). Its base stays the stack.
  if (!j.stack) {
    const old = originSha(t);
    const rebased = lanTry(t, ["rebase", "--quiet", old]);
    if (rebased.code !== 0) {
      const files = lanGit(t, ["diff", "--name-only", "--diff-filter=U"]).trim().split("\n").filter(Boolean);
      lanTry(t, ["rebase", "--abort"]);
      return blockAndPark(t, j, `rebase onto origin/${t.target} conflicts in: ${files.join(", ") || rebased.stderr.trim()}`);
    }
    j.base = old;
  }
  delete j.redOnBase;
  save(t, j);
  const pre = await precheck(t, j);
  if (pre !== null) return pre;
  if (!t.run.gate) {
    j.gate = j.redOnBase?.length ? `off(${redOnBaseMark(j)})` : "off";
    delete j.redOnBase;
    j.phase = "publish";
    save(t, j);
    return "next";
  }
  const lines = t.ctx.project.gate.map((command) => expandCommand(command, t.ctx.lane.name, t.target));
  const before = t.ctx.project.precheck.map((command) => ({ what: "precheck", line: expandCommand(command, t.ctx.lane.name, t.target), merge: true }));
  for (const [at, line] of lines.entries()) {
    const r = await execLine(t, line);
    appendLog(t.files.log, `gate ${line} -> ${r.code}\n${r.stdout}${r.stderr}`);
    if (r.code === 0) continue;
    const red = await redAgain(t, j, "gate", lines, at, false, before);
    if (red === null) continue;
    j.gate = `fail: ${red.line}`;
    return fixRound(t, j, [`gate command failed: ${red.line}\n${red.fresh ? newText(red) : tailLines(`${red.r.stdout}${red.r.stderr}`, 200)}`], `gate failed (${red.line})`);
  }
  const marks = [
    ...(t.ctx.project.checkSet && t.ctx.project.checkSet !== "full" ? [t.ctx.project.checkSet] : []),
    ...(j.redOnBase?.length ? [redOnBaseMark(j)] : []),
  ];
  j.gate = marks.length ? `pass(${marks.join("; ")})` : "pass";
  delete j.redOnBase;
  j.phase = "publish";
  save(t, j);
  return "next";
}

async function publish(t, j) {
  const { lane, store, actor } = t.ctx;
  checkpoint();
  lanGit(t, ["fetch", "--quiet", "origin"]);
  const head = lanGit(t, ["rev-parse", "HEAD"]).trim();
  const fork = lanGit(t, ["merge-base", "HEAD", `origin/${t.target}`]).trim();
  const pushed = lanTry(t, ["push", "--force", "origin", `HEAD:refs/heads/review/${j.id}`]);
  if (pushed.code !== 0) throw new Refused(`push of review/${j.id} failed: ${pushed.stderr.trim()}`);
  t.stage("idle");
  const result = [
    `lane=${lane.name}`,
    `model=${j.models.join("+")}`,
    `sessions=${j.sessions.join(",")}`,
    `turns=${j.turns}`,
    `cost=$${j.cost.toFixed(4)}`,
    `verdict=${j.verdict ?? "none"}`,
    `gate=${j.gate ?? "none"}`,
  ].join(" ");
  markDone(store, j.id, actor, { commits: `${fork}..${head}`, result, resultDoc: readResult(t), user: t.ctx.machine.user, usage: { turns: j.turns, cost: j.costReported ? j.cost : null, unit: t.agent.costUnit ?? null, tier: itemRecord(t, j.id).fm.tier ?? null } });
  resetLane(t);
  dropJournal(t);
  t.log(`published ${j.id} at review/${j.id}`);
  return ended(t, j, "review");
}

// The second Ctrl-C: the agent is gone, the work goes to its wip ref and, as a patch file,
// into the note of the task that is given back. When the work cannot be pushed the lane and
// the journal stay, as for any park.
function parkOnStop(t) {
  const j = readJournal(t.files.journal);
  if (!j) return { status: "stopped-by-signal" };
  try {
    let note = "Stopped by the owner before any work was kept.";
    let patch;
    if (hasWork(t)) {
      commitWip(t, j);
      patch = path.join(t.files.dir, `${t.ctx.lane.name}.${j.id}.patch`);
      fs.writeFileSync(patch, lanGit(t, ["diff", "--binary", `origin/${t.target}..HEAD`]));
      note = `Stopped by the owner; the work is at ${wipRef(t, j.id)}.`;
    }
    park(t, j);
    parkTask({ ...t.ctx, values: { note, patch }, positionals: [j.id] });
    t.activity("idle");
    return { status: "parked", id: j.id, note: patch ? `work at ${wipRef(t, j.id)}` : "no work yet" };
  } catch (e) {
    t.log(`could not park ${j.id}: ${e.message.split("\n")[0]}`);
    return { status: "stopped-by-signal", id: j.id, note: "not parked; the journal is kept" };
  }
}

const PHASES = { implement, review, gate, publish };
const DOING = { implement: (id) => `building ${id}`, review: (id) => `review of ${id}`, gate: (id) => `gate ${id}` };
const PRECHECKING = (id) => `precheck ${id}`;

// Whether a lane's recorded phase is one a tick holds only while it works: the DOING phases
// and the precheck inside the gate, on a task, and the phases of a bundle (`bundle ...`, SPEC
// 7.3). In a lane no runner works in and no pass is about to resume, such a record is what a
// killed tick left behind, and the pass replaces it (SPEC 8.10); every other phase is a rest.
export function workingPhase(text) {
  if (text.startsWith("bundle ")) return true;
  const id = text.slice(text.lastIndexOf(" ") + 1);
  return [...Object.values(DOING), PRECHECKING].some((phase) => phase(id) === text);
}

// The start time `ps` reports on macOS is in whole seconds; the lock allows the same slack.
const START_SLACK = 2;
const runLock = (project, lane) => `run-${project.project}-${lane.name}.lock`;

// Whether a runner may be at work in the lane, in this process or another: a tick or a bundle
// holds the lane's run lock from its start to its end. The lock file is only read, never taken
// or removed: no file, or one whose pid is not running, is no runner; a file that cannot be
// read or names no pid, as one caught between its creation and its write, may be one. A pid
// that runs is the holder only while it is the process that took the lock: a lock from before
// the last boot, or one whose pid now belongs to a process with another start time, is stale
// (the rule of the lock itself, 8.3), or a lane whose tick died would never be kept again.
export function runnerIn(home, project, lane) {
  let text;
  try {
    text = fs.readFileSync(path.join(home, "locks", runLock(project, lane)), "utf8");
  } catch (e) {
    return e.code !== "ENOENT";
  }
  const [first, ...rest] = text.split("\n");
  const pid = Number(first.trim());
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  let info = null;
  try {
    info = JSON.parse(rest.join("\n"));
  } catch {}
  const boot = bootId();
  if (info?.boot && boot && info.boot !== boot) return false;
  const start = info?.start ? startOf(pid) : null;
  return !(start && Math.abs(start - info.start) > START_SLACK);
}

function newJournal(t, rec) {
  const target = `origin/${t.target}`;
  const mb = lanTry(t, ["merge-base", "HEAD", target]);
  return {
    id: rec.stem,
    phase: "implement",
    agent: t.agent.name,
    sessionId: t.agent.newSession(),
    sessionStarted: false,
    resumedAtLimit: false,
    attempts: 0,
    round: 0,
    bodyHash: hash(rec.body),
    base: mb.code === 0 ? mb.stdout.trim() : originSha(t),
    startedAt: new Date().toISOString(),
    lastError: null,
    bodyChanged: false,
    findings: [],
    turns: 0,
    cost: 0,
    costReported: false,
    sessions: [],
    models: [],
    verdict: null,
    gate: null,
  };
}

const two = (n) => String(n).padStart(2, "0");
export const localDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

// Tasks this lane started on the machine's local calendar day, counted from the store.
export function startedToday(state, actor, now = new Date()) {
  const today = localDay(now);
  return state.records.filter((r) => r.fm.kind === "task" && r.fm.claimed_by === actor && Number.isFinite(Date.parse(r.fm.claimed_at ?? "")) && localDay(new Date(r.fm.claimed_at)) === today).length;
}

// Why the lane must not start another task now, or null (SPEC 8.11).
function holdBack(t, state, now = new Date()) {
  const { actor } = t.ctx;
  const max = t.run.maxTasksPerDay;
  if (max !== null && startedToday(state, actor, now) >= max) {
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return `maxTasksPerDay ${max} reached; the next task starts on ${localDay(tomorrow)}`;
  }
  if (t.run.unansweredPolicy === "wait") {
    const waiting = state.records.find((r) => r.fm.kind === "task" && r.fm.state === "needs-input" && r.fm.claimed_by === actor);
    if (waiting) return `waiting for an answer to ${waiting.stem} (unansweredPolicy wait)`;
  }
  return null;
}

// Whether the lane may make its fallback task (SPEC 8.12): at most one open per lane, only
// when the rule selects at least one gap and the runner has a model for its tier. The limits
// of 8.11 are checked afterwards, as for any start.
function idleWork(t, state) {
  const rule = t.run.whenIdle?.gaps;
  if (!rule) return false;
  const { actor, project } = t.ctx;
  const open = openIdleTask(state, actor);
  if (open) {
    t.log(`whenIdle: ${open.stem} is still open`);
    return false;
  }
  if (!idleGapCandidates(project, state, rule).length) return false;
  const { model, why } = resolveModel(project, { fm: { kind: "task", tier: rule.tier ?? undefined } });
  if (model === null) t.log(`whenIdle: not making a task: ${why}`);
  return model !== null;
}

async function locked(t) {
  const { ctx, files } = t;
  const { store, machine, lane, actor, home, project } = ctx;
  // A runner killed while the lane was on the base (SPEC 8.4): the lane goes back to the
  // task's commits before anything else, also in a tick that ends early below.
  const left = readJournal(files.journal);
  if (left?.onBase) backFromBase(t, left);
  try {
    store.sync();
  } catch (e) {
    t.log(`sync failed: ${e.message.split("\n")[0]}`);
    return { status: "offline", note: e.message.split("\n")[0] };
  }
  const view = hostView(machine, home, { sync: true });
  const control = pauseOf(machine, home, store.dir, view);
  if (pausedNow(control)) {
    const until = control.pausedUntil;
    t.log(`paused ${until ? `until ${until}` : "until resumed"}: ${control.reason}`);
    t.activity(`paused: ${control.reason}`);
    return { status: "paused", until, note: control.reason };
  }
  const unassigned = notWorked(view, machine, project.project);
  if (unassigned) {
    t.log(unassigned);
    return { status: "idle", note: unassigned };
  }
  const short = shortOf(machine.runner, lane.path);
  if (short) {
    t.log(`resources short: ${short}`);
    t.activity(`waiting for resources: ${short}`);
    return { status: "resources", note: short };
  }
  if (!workerLane(lane)) return { status: "busy", note: `lane ${lane.name} is the project's own checkout; the worker does not work in it` };
  if (!ownCheckout(lane) || fs.existsSync(files.journal)) healLane(t);
  lanGit(t, ["fetch", "--quiet", "origin"]);
  if (t.run.reconcile) {
    try {
      const { json } = reconcile({ ...ctx, values: { apply: true }, positionals: [], state: undefined });
      if (json.landed.length) t.log(`reconcile landed ${json.landed.join(", ")}`);
    } catch (e) {
      t.log(`reconcile failed: ${e.message.split("\n")[0]}`);
    }
  }
  const kind = laneKind(lane);
  let state = store.load();
  if (maxStack(ctx) && reopenStacked(ctx, lane.path, t.log, state)) state = store.load();
  // What the tick line says of a task this tick took stacked.
  let stackedNow = null;
  let journal = readJournal(files.journal);
  if (journal) {
    journal.agent ??= DEFAULT_AGENT;
    if (journal.agent !== t.agent.name) {
      throw new Refused(
        `journal ${files.journal} was written by agent ${journal.agent} but the machine file selects ${t.agent.name}; select ${journal.agent} again to finish it or delete the journal to discard that run`,
      );
    }
    const rec = state.byId.get(journal.id);
    if (rec?.fm.state === "claimed" && rec.fm.claimed_by === actor) {
      // the journal and the store agree
    } else if (rec?.fm.state === "review" && journal.phase === "publish") {
      resetLane(t);
      dropJournal(t);
      return { status: "finished", id: journal.id };
    } else {
      t.log(`${journal.id} is no longer claimed by ${actor}`);
      park(t, journal);
      journal = null;
    }
  }
  if (!journal) {
    const mine = claimedTasks(state, (by) => by === actor);
    // Only a server lane is the worker's alone: elsewhere a claim without a journal is a
    // session's, and so is a tree with changes or commits that no remote holds.
    const busy = kind === "server" ? null : mine.length ? `${mine[0].stem} is claimed there without a journal of the worker` : laneBusy({ ...ctx, state }, lane);
    if (busy) return { status: "busy", note: busy };
    if (mine.length) {
      journal = newJournal(t, mine[0]);
      // The journal of a stacked take was lost: the lane is still the stack, and stays it.
      const on = maxStack(ctx) ? asList(mine[0].fm.stacked_on) : [];
      if (on.length) {
        journal.base = cutOf(t, mine[0].stem, on) ?? journal.base;
        journal.stack = { on, at: journal.base };
        t.log(`took up ${mine[0].stem} without a journal: the lane stays cut from the review ${on.length === 1 ? "branch" : "branches"} of ${on.join(", ")}`);
      }
    } else {
      let next = takeable(ctx, state, eligibleTasks(state, kind), t.log)[0];
      // Nothing eligible: what the lane may take stacked on reviewed work, before any fallback.
      const stacks = next ? [] : stackable(ctx, state, kind, t.log);
      const fallback = next || stacks.length || kind !== "server" || ctx.scope?.plans ? false : idleWork(t, state);
      if (!next && !stacks.length && !fallback) {
        if (project.services.down.length && readActive(home) === project.project && machineClaims(state, machine).length === 0) {
          down(ctx);
        }
        t.activity("idle");
        return { status: "idle" };
      }
      const held = holdBack(t, state);
      if (held) {
        t.log(`not starting ${next?.stem ?? stacks[0]?.rec.stem ?? "a whenIdle task"}: ${held}`);
        t.activity(`idle: ${held}`);
        return { status: "idle", note: held };
      }
      const decision = ctx.slots === "worker" ? { action: "start" } : startDecision(ctx, state, (other, r) => resolveModel(other, r).model !== null);
      if (decision.action === "wait") {
        const note = `${decision.active} task(s) already claimed on this machine across projects (maxActiveLanes ${decision.cap})`;
        t.log(`waiting: ${note}`);
        t.activity("idle");
        return { status: "idle", note };
      }
      if (decision.action === "yield") {
        t.log(`yielding to ${decision.to}`);
        return { status: "yielded", note: `yielding to ${decision.to}` };
      }
      if (!next && !stacks.length) {
        const id = createIdleTask(store, project, actor, t.run.whenIdle.gaps);
        if (!id) return { status: "idle" };
        t.log(`whenIdle: made ${id}`);
        state = store.load();
        next = state.byId.get(id);
      }
      if (next) {
        try {
          startLane({ ...ctx, state }, next.stem);
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          t.log(`cannot take ${next.stem}: ${e.message}`);
          return { status: "idle", note: e.message };
        }
        state = store.load();
        journal = newJournal(t, state.byId.get(next.stem));
      } else {
        const taken = takeStacked(t, state, kind, stacks);
        if (taken.status) return taken;
        state = store.load();
        journal = newJournal(t, state.byId.get(taken.id));
        // The task's own commits come after the stack it was cut from, not after the work branch.
        journal.base = lanGit(t, ["rev-parse", "HEAD"]).trim();
        journal.stack = { on: taken.on, at: journal.base };
        stackedNow = `stacked on ${taken.on.join(", ")}`;
        t.log(`claimed ${taken.id} ${stackedNow}`);
      }
    }
    save(t, journal);
  }
  const rec = state.byId.get(journal.id);
  const bodyHash = hash(rec.body);
  if (bodyHash !== journal.bodyHash) {
    journal.bodyHash = bodyHash;
    journal.bodyChanged = true;
    save(t, journal);
  }
  const noted = (note) => [stackedNow, note].filter(Boolean).join("; ");
  for (let first = true; ; first = false) {
    checkpoint();
    // A task the worker took stacked, whose base left review without landing, is parked before
    // its next phase. The journal's `stack` says the take was the worker's.
    if (journal.stack && asList(rec.fm.stacked_on).length) {
      const now = first ? state : store.load();
      const mine = now.byId.get(journal.id);
      const lost = mine?.fm.state === "claimed" && mine.fm.claimed_by === actor ? lostBases(now, mine) : [];
      if (lost.length) return parkStacked(t, journal, now, lost);
    }
    const phase = PHASES[journal.phase];
    if (!phase) throw new Refused(`journal has an unknown phase ${journal.phase}`);
    if (DOING[journal.phase]) t.activity(DOING[journal.phase](journal.id));
    const out = await phase(t, journal);
    if (out === "done") {
      const note = noted(journal.ended === "needs-input" ? "needs input" : null);
      return { status: "finished", id: journal.id, ...(note ? { note } : {}) };
    }
    if (out === "stop") return { status: "stopped", id: journal.id, note: noted(journal.lastError ?? "limit") };
  }
}

// What became of the tasks a task is stacked on, for a log line and a note.
const lostText = (state, lost) => lost.map((id) => `${id}, which is ${state.byId.get(id)?.fm.state ?? "missing"}`).join(" and ");

// Takes the first of `stacks` that can be cut from its review branches and claimed (SPEC
// 8.3): { id, on }, or the result of a tick that took none. The claim and the branch are the
// stacked claim's (SPEC 3), under the worker's rule: the rule holds again in the store the
// claim is written to, and each review branch is at the commit its review passed. A take
// that the branches as they stand do not allow is logged once and not tried again.
function takeStacked(t, state, kind, stacks) {
  const { ctx } = t;
  const { lane } = ctx;
  lanGit(t, ["fetch", "--quiet", "--prune", "origin"]);
  const rule = (s, r) => {
    const on = stackedTake(s, r, kind, maxStack(ctx));
    if (!on) throw new Refused(`${r.stem} is no longer held only by tasks in review that passed their review`);
    const tips = reviewTips(lane.path);
    const moved = stackOf(s, on).find((id) => tips.get(id) !== passedTip(s.byId.get(id)));
    if (moved) throw new StackRefused(`origin/review/${moved} is not at the commit its review passed`);
    return on;
  };
  let note = null;
  for (const { rec, bases } of stacks) {
    try {
      const id = startLane({ ...ctx, state }, rec.stem, { stacked: true, rule });
      return { id, on: asList(ctx.store.load().byId.get(id).fm.stacked_on) };
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (!(e instanceof StackRefused)) {
        // Another lane was first, or the store moved: the next one is tried in the store as it is now.
        note = e.message;
        t.log(`cannot take ${rec.stem}: ${e.message}`);
        state = ctx.store.load();
        continue;
      }
      giveUp(t, state, stackMark(state, rec, bases));
      note = `not taking ${rec.stem} stacked on ${bases.join(", ")}: ${e.message}`;
      t.log(note);
    }
  }
  t.activity("idle");
  return { status: "idle", note };
}

// A task the lane holds, stacked on a task that left review without landing (SPEC 8.5): the
// work is parked and the task given back with a note, as lk park does. It is not built again
// on something else here, and it does not count as a task that ended in needs-input.
function parkStacked(t, j, state, lost) {
  const why = lostText(state, lost);
  const work = hasWork(t) ? ` The work is kept at ${wipRef(t, j.id)}.` : "";
  t.log(`${j.id} is stacked on ${why}`);
  park(t, j);
  parkTask({ ...t.ctx, values: { note: `Parked by the worker: ${j.id} is stacked on ${why}, so its branch cannot land as it is.${work}` }, positionals: [j.id] });
  t.activity("idle");
  return { status: "parked", id: j.id, note: `stacked on ${why}` };
}

// The tasks in review that the worker stacked, on a task that left review without landing.
export const stackedLost = (state) => state.records.filter((r) => workerReview(r) && lostBases(state, r).length);

// The same for a task in review that the worker stacked (SPEC 8.5): it goes back to open with
// a note, as lk reject does, and its review branch is kept under refs/wip/rejected. Only a
// task whose last review record is the worker's: one stacked by hand stays in review, where
// lk check warns about it. One reopened task may leave another without its base, so the
// store is read again after each. `cwd` is a clone of the project that reaches its remote.
// Says whether a task was reopened.
export function reopenStacked(ctx, cwd, log, state = ctx.store.load({ strict: false })) {
  if (!(ctx.project.bundle?.maxStack > 0)) return false;
  const tried = new Set();
  let any = false;
  for (;;) {
    const rec = stackedLost(state).find((r) => !tried.has(r.stem));
    if (!rec) return any;
    tried.add(rec.stem);
    const why = lostText(state, lostBases(state, rec));
    try {
      const kept = keepReview(cwd, rec.stem);
      const warn = reopen(ctx, cwd, rec.stem, `Parked by the worker: ${rec.stem} is stacked on ${why}, so its branch cannot land as it is.${kept ? ` The work is kept at ${kept}.` : ""}`);
      any = true;
      log(`parked ${rec.stem}, which was in review: stacked on ${why}${warn ? ` (${warn})` : ""}`);
    } catch (e) {
      log(`could not park ${rec.stem}: ${e.message.split("\n")[0]}`);
    }
    state = ctx.store.load({ strict: false });
  }
}

// Copies the review branch of a task to refs/wip/rejected/<id> before the task is reopened,
// so that the note names a ref that holds the work: the ref, or null for a task without a
// review branch. A copy that fails leaves the task in review for the next try.
function keepReview(cwd, id) {
  const fetched = gitTry(["fetch", "--quiet", "--prune", "origin"], { cwd });
  if (fetched.code !== 0) throw new Refused(`the fetch failed: ${fetched.stderr.trim().split("\n")[0]}`);
  const sha = gitTry(["rev-parse", "--verify", "-q", `refs/remotes/origin/review/${id}`], { cwd });
  if (sha.code !== 0) return null;
  const ref = `refs/wip/rejected/${id}`;
  const kept = gitTry(["push", "--force", "origin", `${sha.stdout.trim()}:${ref}`], { cwd });
  if (kept.code !== 0) throw new Refused(`could not push ${ref}: ${kept.stderr.trim().split("\n")[0]}`);
  return ref;
}

// The commit a lane was cut from for a stacked take of `id` on `on` (SPEC 8.3), read from the
// lane when the journal that named it is gone: with one base, where the lane left that
// review branch; with several, the merge of the last one. Null when neither is found.
function cutOf(t, id, on) {
  if (on.length === 1) {
    const mb = lanTry(t, ["merge-base", "HEAD", `origin/review/${on[0]}`]);
    return mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : null;
  }
  const merge = lanTry(t, ["log", "--first-parent", "--merges", "--fixed-strings", `--grep=merge review/${on.at(-1)}: a base of ${id}`, "--format=%H", "-1", "HEAD"]);
  return merge.code === 0 && merge.stdout.trim() ? merge.stdout.trim() : null;
}

const bundled = new Map();

// The lane the worker bundles in now, or null (SPEC 7.3): the first of the free dev lanes
// `lanes`, on a full-gate machine of a project with a bundle block, when bundle.min tasks
// are ready, when the oldest ready task has waited in review longer than
// bundle.maxWaitHours, or when some are and nothing else is left (`quiet`). The worker does not bundle
// twice over the same branches and ready tasks: what one bundle left, the next would leave.
export function bundleLane(ctx, state, lanes, quiet) {
  const { project } = ctx;
  if (!project.bundle || !lanes.length || (project.checkSet ?? FULL_SET) !== FULL_SET) return null;
  const cwd = lanes[0].path;
  if (gitTry(["fetch", "--quiet", "--prune", "origin"], { cwd }).code !== 0) return null;
  let found;
  try {
    found = survey({ ...ctx, state }, cwd);
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
  if (!found.ready.length) return null;
  const since = Math.min(...found.ready.map((r) => Date.parse(r.fm.review_at ?? "")).filter(Number.isFinite));
  const overdue = Date.now() - since > project.bundle.maxWaitHours * 3600000;
  if (found.ready.length < project.bundle.min && !quiet && !overdue) return null;
  const base = gitTry(["rev-parse", "--verify", "-q", `refs/remotes/origin/${project.integrationBranch}`], { cwd }).stdout.trim();
  const mark = [found.start, base, ...found.ready.map((r) => `${r.stem}@${found.tips.get(r.stem)}`)].join(" ");
  if (bundled.get(project.project) === mark) return null;
  bundled.set(project.project, mark);
  return lanes[0];
}

// What lk said in the stderr of an lk that failed. The commands it ran wrote there too, so
// it is the last line that starts with "lk: "; without one, the first line.
function ownWords(stderr) {
  const said = stderr.trim().split("\n");
  return said.findLast((line) => line.startsWith("lk: ")) ?? said[0];
}

// How often the worker reads what its bundle does now.
const BUNDLE_POLL_MS = 1000;
// How long the worker waits for the store lock to write `idle` once its bundle has ended.
const IDLE_WAIT_MS = 10000;
const IDLE_POLL_MS = 250;
// How long the worker leaves the store lock alone after a write of its own: twice the time
// between two looks of a bundle that waits for it (lock.mjs), and less than a poll.
const TURN_MS = 500;

// The writer of a lane's record while its bundle runs (SPEC 7.3): record(text) is one try and
// says whether the write is settled.
//   true   nothing is left to do: the record says `text`, or the write failed and was logged
//   false  the write waits for a later call: the store lock is held, or a try is not due
// The bundle writes the same store checkout, so `take()` tries the store lock ({ release } or
// { holder }) and a held one puts the write off, with one log line per write that waits. After
// a write of its own the worker leaves the lock alone for TURN_MS, so a bundle that waits for
// it gets it first: a timer that a slow write held up fires again at once. After a write that
// failed it tries no sooner than a heartbeat interval later, as a tick does: each try is a
// push made under the lock. `last` is the write after the bundle has ended, which waits for
// neither. `due(text)` says whether there is something to write, `write(text)` writes it.
export function bundleRecorder({ heartbeatSec, due, take, write, log, now = Date.now }) {
  let putOff = false;
  let notBefore = 0;
  return (text, { last = false } = {}) => {
    try {
      if (!due(text)) return true;
      if (!last && now() < notBefore) return false;
      const lock = take(text);
      if (!lock.release) {
        if (!putOff) log(`activity write put off: ${waitingLine(lock.holder)}`);
        putOff = true;
        return false;
      }
      putOff = false;
      try {
        write(text);
      } finally {
        lock.release();
      }
      notBefore = now() + TURN_MS;
    } catch (e) {
      notBefore = now() + heartbeatSec * 1000;
      log(`activity write failed: ${e.message.split("\n")[0]}`);
    }
    return true;
  };
}

// Tries `once()` every `pollMs` until it says true or `waitMs` have passed; whether it did.
export async function retried(once, waitMs, pollMs, { now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  for (const end = now() + waitMs; ; ) {
    if (once()) return true;
    if (now() >= end) return false;
    await sleep(pollMs);
  }
}

// One lk bundle in the lane, as a process of its own, so a gate does not hold the worker. The
// lane's heartbeat follows the bundle (SPEC 7.3, 8.10): `bundle gate <n>/<maxGates>: <ids>`
// while a gate runs, written again every heartbeat interval, and `idle` when the bundle ends.
// The bundle writes the same store checkout, so each write here is made under the store lock;
// while the bundle holds it, the write is put off to the next poll.
export async function bundleTick(ctx) {
  const { project, home, lane } = ctx;
  const files = runFiles(home, project.project, lane.name);
  fs.mkdirSync(files.dir, { recursive: true });
  let release;
  try {
    release = takeLock(home, runLock(project, lane), "runner");
  } catch (e) {
    if (e instanceof Refused) return { status: "locked", note: e.message };
    throw e;
  }
  const heartbeatSec = ctx.machine.runner.heartbeatSec;
  // From a timer, where nothing catches: a log that cannot be written must not end the worker.
  const log = (message) => {
    try {
      appendLog(files.log, `${new Date().toISOString()} ${message}`);
    } catch {}
  };
  const record = bundleRecorder({
    heartbeatSec,
    due: (text) => Object.keys(activityWrites(ctx.store.dir, ctx.actor, text, { heartbeatSec, force: false })).length > 0,
    take: (text) => tryLock(home, storeLockName(project.project), { actor: ctx.actor, command: `lk run: activity ${text}`, since: new Date().toISOString() }, { log }),
    write: (text) => setActivity(ctx.store, ctx.actor, text, { heartbeatSec }),
    log,
  });
  // Whether the lane's record may name the bundle, so that it must say `idle` at the end.
  let shown = false;
  const follow = () => {
    const now = bundleNow(home, project.project, lane.name);
    if (now === null) return;
    shown = true;
    record(now.activity);
  };
  const beat = setInterval(follow, BUNDLE_POLL_MS);
  try {
    const r = await exec([process.execPath, process.argv[1], "bundle"], { cwd: lane.path, env: { ...process.env, ...ctx.env } });
    clearInterval(beat);
    // The bundle is gone, and a lock it left is taken over; another writer is waited for.
    if (shown) await retried(() => record("idle", { last: true }), IDLE_WAIT_MS, IDLE_POLL_MS);
    shown = false;
    appendLog(files.log, `${new Date().toISOString()} lk bundle -> ${r.code}\n${r.stdout}${r.stderr}`);
    // A task the bundle sent back may be the base of a stacked one it left in review (SPEC 8.5).
    try {
      reopenStacked({ ...ctx, store: createStore(project, home) }, lane.path, log);
    } catch (e) {
      log(`stacked tasks not looked at: ${e.message.split("\n")[0]}`);
    }
    if (r.code !== 0) return { status: "error", note: `lk bundle: ${ownWords(r.stderr) || `exit ${r.code}`}` };
    const landed = /^bundle [0-9a-f]{7} on .*$/m.exec(r.stdout);
    return landed ? { status: "finished", note: landed[0] } : { status: "idle", note: /^nothing bundled.*$/m.exec(r.stdout)?.[0] };
  } finally {
    clearInterval(beat);
    // A worker that was stopped ends its bundle with it: one try, without a wait.
    if (shown) record("idle", { last: true });
    release();
  }
}

export async function tick(ctx) {
  const { project, machine, home, lane } = ctx;
  const files = runFiles(home, project.project, lane.name);
  fs.mkdirSync(files.dir, { recursive: true });
  const t = {
    agent: agentAdapter(machine.runner.agent),
    ctx,
    files,
    run: project.run,
    target: project.landBranch,
    wrap: machine.runner.wrap === "" ? [] : machine.runner.wrap.split(/\s+/),
    log: (message) => appendLog(files.log, `${new Date().toISOString()} ${message}`),
    heartbeatSec: machine.runner.heartbeatSec,
    doing: null,
  };
  // The lane's activity record in the store (SPEC 8.10): written when it changes and, while
  // the tick works, at most once per heartbeat interval. A failed write is logged, never fatal.
  const record = (fn, what = "activity") => {
    try {
      fn();
    } catch (e) {
      t.log(`${what} write failed: ${e.message.split("\n")[0]}`);
    }
  };
  t.activity = (text) => {
    t.doing = text;
    record(() => setActivity(ctx.store, ctx.actor, text, { heartbeatSec: t.heartbeatSec }));
  };
  t.stage = (text) => {
    t.doing = text;
    stageActivity(ctx.store, ctx.actor, text, { heartbeatSec: t.heartbeatSec });
  };
  let release;
  try {
    release = takeLock(home, runLock(project, lane), "runner");
  } catch (e) {
    if (e instanceof Refused) return { status: "locked", note: e.message };
    throw e;
  }
  const beat = setInterval(() => t.doing && record(() => setActivity(ctx.store, ctx.actor, t.doing, { heartbeatSec: t.heartbeatSec })), t.heartbeatSec * 1000);
  beat.unref();
  try {
    const r = await locked(t);
    if (r.status !== "offline") record(() => writeStatusPage({ ...ctx, state: ctx.store.load() }), "status page");
    return r;
  } catch (e) {
    if (e instanceof Stopped && live.parking) return parkOnStop(t);
    throw e;
  } finally {
    clearInterval(beat);
    release();
  }
}
