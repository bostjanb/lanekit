import { spawn } from "node:child_process";
import readline from "node:readline";
import os from "node:os";
import { expandHome, laneActor } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { gitTry } from "../git.mjs";
import { claimedTasks, laneStates } from "../lanes.mjs";
import { colourWanted, widthOf } from "../term.mjs";
import { applyAction } from "../ui/actions.mjs";
import { applyHostAction, hostDetail } from "../ui/hosts.mjs";
import { createConsole, TABS } from "../ui/console.mjs";
import { createSession, entryOf, oldestFirst, toKey } from "../ui/inbox.mjs";
import { answerItem, answerText } from "./answer.mjs";
import { hostModel } from "./host.mjs";
import { digestItems } from "./inbox.mjs";
import { dashboardModel } from "./overview.mjs";
import { run as planShow } from "./plan-show.mjs";
import { run as show } from "./show.mjs";

const USAGE = `lk ui [--tab ${TABS.join("|")}] [--who <name>]`;

export const meta = {
  usage: USAGE,
  summary: "The console: the dashboard, the plans, your inbox, the lanes and, with a portfolio, the hosts in tabs, with the detail of each row; without a terminal, print one tab (the inbox unless --tab names another)",
  mode: "write",
  options: { who: { type: "string" }, tab: { type: "string" } },
};

export const REDRAW_MS = 5000;
export const SYNC_MS = 30000;

function entries(state, owner) {
  const open = state.records.filter((r) => r.fm.waits_on === owner && ((r.fm.kind === "question" && r.fm.state === "open") || (r.fm.kind === "task" && r.fm.state === "needs-input")));
  return oldestFirst(digestItems(state, open).map((d) => entryOf(state.byId.get(d.id), d)));
}

export function sessionFor(ctx) {
  const owner = ctx.values.who ?? ctx.machine.user;
  return createSession({
    owner,
    load: () => entries(ctx.store.load(), owner),
    answer: (id, key, note) => answerText(answerItem(ctx.store, id, key, note)),
  });
}

function lanesOf(ctx) {
  const busy = new Map(laneStates(ctx).map((l) => [l.name, l.busy]));
  return ctx.machine.lanes
    .filter((l) => l.project === ctx.project.project)
    .map((l) => {
      const task = claimedTasks(ctx.state, (by) => by === laneActor(ctx.machine, l))[0];
      const dir = expandHome(l.path);
      const home = os.homedir();
      return { name: l.name, kind: l.kind ?? "dev", dir, path: dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir, busy: busy.get(l.name) ?? null, item: task?.stem ?? null, title: task?.fm.title ?? null };
    });
}

function laneDetail(c, lane) {
  const head = gitTry(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: lane.dir });
  const lines = [`path    ${lane.dir}`, `kind    ${lane.kind}`, `branch  ${head.code === 0 ? head.stdout.trim() : "-"}`, `state   ${lane.item ? `holds ${lane.item}` : (lane.busy ?? "free")}`];
  if (lane.item) lines.push("", show({ ...c, positionals: [lane.item] }).text);
  return { title: `Lane ${lane.name}`, text: lines.join("\n") };
}

// The console over a store. `now` fixes the clock of the dashboard, for tests.
export function consoleFor(ctx, { now = null, tab, fresh = false } = {}) {
  const owner = ctx.values.who ?? ctx.machine.user;
  let c = ctx;
  let lanes = [];
  let hosts = null;
  return createConsole({
    owner,
    tab,
    load() {
      const state = ctx.store.load({ strict: false });
      c = { ...ctx, state, values: {} };
      lanes = lanesOf(c);
      const at = now ?? new Date();
      hosts = ctx.machine.portfolio ? hostModel(ctx.machine, ctx.home, { offline: !fresh, now: at }) : null;
      return { dash: dashboardModel(c, at), entries: entries(state, owner), lanes, hosts };
    },
    answer: (id, key, note) => answerText(answerItem(ctx.store, id, key, note)),
    act: (action) => (action.type.startsWith("host") ? applyHostAction(ctx, action) : applyAction(ctx.store, ctx.actor, action)),
    detail(ref) {
      if (ref.kind === "plan") return { title: `Plan ${ref.id}`, text: planShow({ ...c, positionals: [ref.id] }).text };
      if (ref.kind === "lane") return laneDetail(c, lanes.find((l) => l.name === ref.id));
      if (ref.kind === "host" || ref.kind === "hproject") return hostDetail({ hosts }, ref);
      return { title: ref.id, text: show({ ...c, positionals: [ref.id] }).text };
    },
  });
}

// Feeds the keys of a terminal to a console and draws it on the alternate screen: again
// every `redrawMs` from the local checkout, and after each background sync, which starts
// every `syncMs`. startSync(done) runs one sync and calls done(error text or null).
export function drive(session, input, output, { redrawMs = REDRAW_MS, syncMs = SYNC_MS, startSync = null } = {}) {
  return new Promise((resolve) => {
    const opts = () => ({ width: widthOf(output), height: output.rows > 0 ? output.rows : 30, colour: colourWanted(output) });
    const draw = () => output.write(`\u001b[H${session.screen(opts()).split("\n").join("\u001b[K\n")}\u001b[K\u001b[J`);
    let syncing = false;
    let open = true;
    const sync = () => {
      if (syncing || !startSync) return;
      syncing = true;
      startSync((failed) => {
        syncing = false;
        if (!open) return;
        session.refresh();
        session.say(failed ? `sync failed: ${failed}` : "");
        draw();
      });
    };
    session.onSync(sync);
    const timers = [
      setInterval(() => {
        session.refresh();
        draw();
      }, redrawMs),
      setInterval(sync, syncMs),
    ];
    const onKey = (ch, key) => {
      if (session.step(toKey(ch, key))) return draw();
      open = false;
      for (const t of timers) clearInterval(t);
      input.off("keypress", onKey);
      output.off("resize", draw);
      input.setRawMode(false);
      input.pause();
      output.write("\u001b[?25h\u001b[?1049l");
      resolve();
    };
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", onKey);
    output.on("resize", draw);
    input.resume();
    output.write("\u001b[?1049h\u001b[?25l");
    draw();
  });
}

// `lk sync` in a process of its own, so that a slow remote never holds a key back; with a
// portfolio `lk host list` follows it, which fetches the portfolio and the stores of the hosts.
function backgroundSync(ctx) {
  let child = null;
  const lk = (args, done) => {
    let err = "";
    child = spawn(process.execPath, [process.argv[1], ...args], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => done(e.message));
    child.on("exit", (code) => {
      child = null;
      done(code === 0 ? null : err.trim().split("\n").at(-1) || `exit ${code}`);
    });
  };
  return {
    start(done) {
      lk(["sync", ...(ctx.values.project ? ["--project", ctx.values.project] : [])], (failed) => {
        if (failed || !ctx.machine.portfolio) done(failed);
        else lk(["host", "list"], done);
      });
    },
    stop: () => child?.kill(),
  };
}

export async function run(ctx) {
  const tab = ctx.values.tab;
  if (tab !== undefined && !TABS.includes(tab)) throw new UsageError(`--tab must be one of ${TABS.join(", ")}`);
  if (tab === "hosts" && !ctx.machine.portfolio) throw new UsageError("--tab hosts needs a portfolio in the machine file: lk machine sync --portfolio <remote>");
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY || ctx.values.json) {
    if (tab === undefined || tab === "inbox") {
      const session = sessionFor(ctx);
      return { text: session.print({ width: widthOf(process.stdout) }), json: session.view().entries };
    }
    return { text: consoleFor(ctx, { fresh: true }).print(tab, { width: widthOf(process.stdout) }), json: null };
  }
  const bg = backgroundSync(ctx);
  await drive(consoleFor(ctx, { tab }), process.stdin, process.stdout, { startSync: bg.start });
  bg.stop();
  return { text: null, json: null };
}
