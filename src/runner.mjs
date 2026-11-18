import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { blockTask } from "./commands/block.mjs";
import { down } from "./commands/down.mjs";
import { markDone } from "./commands/done.mjs";
import { startLane } from "./commands/start.mjs";
import { pausedNow, readControl, writeControl } from "./control.mjs";
import { eligibleTasks } from "./eligibility.mjs";
import { Refused } from "./errors.mjs";
import { checkpoint, exec } from "./exec.mjs";
import { git, gitTry } from "./git.mjs";
import { claimedTasks, machineClaims } from "./lanes.mjs";
import { appendLog, readJournal, runFiles, writeJournal } from "./journal.mjs";
import { takeLock } from "./lock.mjs";
import { readActive } from "./machine-state.mjs";
import { startDecision } from "./portfolio.mjs";
import { shortOf } from "./resources.mjs";
import { expandCommand } from "./shell.mjs";

const LIMIT = /usage limit|rate limit|limit (will )?reset|overloaded|529|429/i;
const LOST_SESSION = /no conversation found|session .*not found/i;

const DEFAULT_IMPLEMENT = `You are working in the lane {lane}, on a checkout of origin/{target}. Implement the work item below completely.
Commit your work in this checkout with conventional commit messages and leave the working tree clean. Do not push and do not edit the item file.
{findings}
When you are done, write the outcome file as JSON: {"status": "done", "summary": "..."}.
If you cannot go on without a human decision, write {"status": "blocked", "question": "..."} instead.
Outcome file: {outcome}

Work item {id}:

{item}
`;

export function modelFor(run, stamp) {
  const text = Array.isArray(stamp) ? stamp.join(" ") : String(stamp ?? "");
  const word = /^[^A-Za-z0-9_-]*([A-Za-z0-9_-]+)/.exec(text)?.[1];
  return (word !== undefined && Object.hasOwn(run.models, word) ? run.models[word] : run.models.default) ?? null;
}

function fill(template, vars) {
  return template.replace(/\{(id|item|lane|target|outcome|findings)\}/g, (_, k) => vars[k]);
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
}

function resetLane(t) {
  const branch = `lane/${t.ctx.lane.name}`;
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

function park(t, j) {
  if (hasWork(t)) {
    if (lanGit(t, ["status", "--porcelain"]).trim() !== "") {
      lanGit(t, ["add", "-A"]);
      lanGit(t, ["commit", "--quiet", "--no-verify", "-m", `wip(${j.id}): parked by the runner`]);
    }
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
  blockTask(t.ctx.store, j.id, `${question}${note}`, "user");
  park(t, j);
  return "done";
}

function fail(t, j, message) {
  j.attempts += 1;
  j.lastError = message;
  t.log(`attempt ${j.attempts}/${t.run.attempts} failed: ${message}`);
  if (j.attempts >= t.run.attempts) return blockAndPark(t, j, `${message} (gave up after ${j.attempts} attempts)`);
  save(t, j);
  return "stop";
}

function newSession(j) {
  j.sessionId = crypto.randomUUID();
  j.sessionStarted = false;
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
  newSession(j);
  save(t, j);
  return "next";
}

function readOutcome(t) {
  try {
    const json = JSON.parse(fs.readFileSync(t.files.outcome, "utf8"));
    return json !== null && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

function limitResume(t, text) {
  const now = Date.now();
  const candidates = [];
  const epoch = /\b(1\d{9})\b/.exec(text);
  if (epoch) candidates.push(Number(epoch[1]) * 1000);
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/.exec(text);
  if (iso) candidates.push(Date.parse(iso[0]));
  const when = candidates.find((c) => Number.isFinite(c) && c > now);
  return new Date(when ?? now + t.ctx.machine.runner.limitSleepSec * 1000).toISOString();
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
  if (j.attempts > 0 && j.lastError) prefix.push(`Note: the previous run failed: ${j.lastError}`);
  const text = prefix.length ? `${prefix.join("\n")}\n\n${prompt}` : prompt;
  const argv = [
    ...t.wrap,
    machine.runner.claude,
    "-p",
    text,
    "--model",
    model,
    "--max-turns",
    String(t.run.maxTurns),
    "--output-format",
    "json",
    "--permission-mode",
    "auto",
    resume ? "--resume" : "--session-id",
    j.sessionId,
  ];
  t.log(`agent ${resume ? "resume" : "start"} session=${j.sessionId} model=${model}`);
  const r = await exec(argv, { cwd: lane.path });
  let obj = null;
  try {
    const parsed = JSON.parse(r.stdout);
    obj = Array.isArray(parsed) ? (parsed.at(-1) ?? null) : parsed;
  } catch {}
  const failed = r.code !== 0 || obj?.is_error === true;
  const errorText = failed ? [obj?.result, obj ? "" : r.stdout, r.stderr].filter(Boolean).join("\n") : "";
  appendLog(t.files.log, `agent exit ${r.code}${obj?.result ? `: ${String(obj.result).slice(0, 2000)}` : ""}${r.stderr ? `\n${r.stderr}` : ""}`);
  j.turns += Number(obj?.num_turns ?? 0) || 0;
  j.cost += Number(obj?.total_cost_usd ?? obj?.cost_usd ?? 0) || 0;
  j.bodyChanged = false;
  if (failed && resume && LOST_SESSION.test(errorText)) newSession(j);
  save(t, j);
  const wip = lanTry(t, ["push", "--force", "origin", `HEAD:${wipRef(t, j.id)}`]);
  if (wip.code !== 0) t.log(`wip push failed: ${wip.stderr.trim()}`);
  return { failed, errorText, code: r.code, limit: failed && LIMIT.test(errorText) };
}

function pauseForLimit(t, res) {
  const until = limitResume(t, res.errorText);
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
  const template = file ? fs.readFileSync(path.resolve(t.ctx.lane.path, file), "utf8") : fallback;
  const findings = j.findings.length ? `Fix these findings from the last review:\n${j.findings.map((f) => `- ${f}`).join("\n")}\n` : "";
  return {
    rec,
    prompt: fill(template, {
      id: j.id,
      item: fs.readFileSync(path.join(t.ctx.store.dir, rec.file), "utf8"),
      lane: t.ctx.lane.name,
      target: t.target,
      outcome: t.files.outcome,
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
  const model = modelFor(t.run, built.rec.fm.stamp);
  if (!model) return fail(t, j, `no model for stamp ${built.rec.fm.stamp ?? "(none)"} and no default`);
  const res = await runAgent(t, j, { model, prompt: built.prompt });
  if (res.limit) return pauseForLimit(t, res);
  if (res.failed) return fail(t, j, describeFailure(res));
  const out = readOutcome(t);
  if (out?.status === "blocked") {
    return blockAndPark(t, j, String(out.question ?? out.summary ?? "the agent reported it is blocked"));
  }
  if (out?.status !== "done") return fail(t, j, "the agent wrote no valid outcome file");
  if (Number(lanGit(t, ["rev-list", "--count", `${j.base}..HEAD`]).trim()) === 0) {
    return fail(t, j, "the agent reported done but the lane has no commits");
  }
  if (lanGit(t, ["status", "--porcelain"]).trim() !== "") return fail(t, j, "the agent left uncommitted changes");
  j.phase = "review";
  j.findings = [];
  j.attempts = 0;
  j.lastError = null;
  newSession(j);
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
  const model = t.run.reviewModel ?? modelFor(t.run, built.rec.fm.stamp);
  const res = await runAgent(t, j, { model, prompt: built.prompt });
  if (res.limit) return pauseForLimit(t, res);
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

async function gate(t, j) {
  lanGit(t, ["fetch", "--quiet", "origin"]);
  const old = originSha(t);
  const rebased = lanTry(t, ["rebase", "--quiet", old]);
  if (rebased.code !== 0) {
    const files = lanGit(t, ["diff", "--name-only", "--diff-filter=U"]).trim().split("\n").filter(Boolean);
    lanTry(t, ["rebase", "--abort"]);
    return blockAndPark(t, j, `rebase onto origin/${t.target} conflicts in: ${files.join(", ") || rebased.stderr.trim()}`);
  }
  j.base = old;
  save(t, j);
  for (const command of t.ctx.project.gate) {
    const line = expandCommand(command, t.ctx.lane.name, t.target);
    const r = await exec([...t.wrap, "sh", "-c", line], { cwd: t.ctx.lane.path });
    const output = `${r.stdout}${r.stderr}`;
    appendLog(t.files.log, `gate ${line} -> ${r.code}\n${output}`);
    if (r.code !== 0) {
      j.gate = `fail: ${line}`;
      return fixRound(t, j, [`gate command failed: ${line}\n${tailLines(output, 200)}`], `gate failed (${line})`);
    }
  }
  j.gate = "pass";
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
  const result = [
    `lane=${lane.name}`,
    `model=${j.models.join("+")}`,
    `sessions=${j.sessions.join(",")}`,
    `turns=${j.turns}`,
    `cost=$${j.cost.toFixed(4)}`,
    `verdict=${j.verdict ?? "none"}`,
    `gate=${j.gate ?? "none"}`,
  ].join(" ");
  markDone(store, j.id, actor, { commits: `${fork}..${head}`, result });
  resetLane(t);
  dropJournal(t);
  t.log(`published ${j.id} at review/${j.id}`);
  return "done";
}

const PHASES = { implement, review, gate, publish };

function newJournal(t, rec) {
  const target = `origin/${t.target}`;
  const mb = lanTry(t, ["merge-base", "HEAD", target]);
  return {
    id: rec.stem,
    phase: "implement",
    sessionId: crypto.randomUUID(),
    sessionStarted: false,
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
    sessions: [],
    models: [],
    verdict: null,
    gate: null,
  };
}

async function locked(t) {
  const { ctx, files } = t;
  const { store, machine, lane, actor, home, project } = ctx;
  try {
    store.sync();
  } catch (e) {
    t.log(`sync failed: ${e.message.split("\n")[0]}`);
    return { status: "offline", note: e.message.split("\n")[0] };
  }
  const control = readControl(store.dir, machine.machine);
  if (pausedNow(control)) {
    const until = control.pausedUntil;
    t.log(`paused ${until ? `until ${until}` : "until resumed"}: ${control.reason}`);
    return { status: "paused", until, note: control.reason };
  }
  const short = shortOf(machine.runner, lane.path);
  if (short) {
    t.log(`resources short: ${short}`);
    return { status: "resources", note: short };
  }
  healLane(t);
  lanGit(t, ["fetch", "--quiet", "origin"]);
  let state = store.load();
  let journal = readJournal(files.journal);
  if (journal) {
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
    if (mine.length) {
      journal = newJournal(t, mine[0]);
    } else {
      const next = eligibleTasks(state, "server").find((r) => modelFor(t.run, r.fm.stamp) !== null);
      if (!next) {
        if (project.services.down.length && readActive(home) === project.project && machineClaims(state, machine).length === 0) {
          down(ctx);
        }
        return { status: "idle" };
      }
      const decision = startDecision(ctx, state, (run, r) => modelFor(run, r.fm.stamp) !== null);
      if (decision.action === "wait") {
        const note = `${decision.active} task(s) already claimed on this machine across projects (maxActiveLanes ${decision.cap})`;
        t.log(`waiting: ${note}`);
        return { status: "idle", note };
      }
      if (decision.action === "yield") {
        t.log(`yielding to ${decision.to}`);
        return { status: "yielded", note: `yielding to ${decision.to}` };
      }
      try {
        startLane({ ...ctx, state }, next.stem);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        t.log(`cannot take ${next.stem}: ${e.message}`);
        return { status: "idle", note: e.message };
      }
      state = store.load();
      journal = newJournal(t, state.byId.get(next.stem));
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
  for (;;) {
    checkpoint();
    const phase = PHASES[journal.phase];
    if (!phase) throw new Refused(`journal has an unknown phase ${journal.phase}`);
    const out = await phase(t, journal);
    if (out === "done") return { status: "finished", id: journal.id };
    if (out === "stop") return { status: "stopped", id: journal.id, note: journal.lastError ?? "limit" };
  }
}

export async function tick(ctx) {
  const { project, machine, home, lane } = ctx;
  const files = runFiles(home, project.project, lane.name);
  fs.mkdirSync(files.dir, { recursive: true });
  const t = {
    ctx,
    files,
    run: project.run,
    target: project.landBranch,
    wrap: machine.runner.wrap === "" ? [] : machine.runner.wrap.split(/\s+/),
    log: (message) => appendLog(files.log, `${new Date().toISOString()} ${message}`),
  };
  let release;
  try {
    release = takeLock(home, `run-${project.project}-${lane.name}.lock`, "runner");
  } catch (e) {
    if (e instanceof Refused) return { status: "locked", note: e.message };
    throw e;
  }
  try {
    return await locked(t);
  } finally {
    release();
  }
}
