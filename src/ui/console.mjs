import { renderDashboard } from "../commands/overview.mjs";
import { hostsLines } from "../hosts.mjs";
import { bar, fmt, isLive } from "../progress.mjs";
import { ago, fit, pad, paintBar, styler } from "../term.mjs";
import { planPriority } from "./actions.mjs";
import { hostOfRef, hostTabRows, moveTarget } from "./hosts.mjs";
import { PRINTABLE, initialView, reduce, renderInbox } from "./inbox.mjs";

export const TABS = ["overview", "plans", "inbox", "lanes", "hosts"];
const TITLE = { overview: "Overview", plans: "Plans", inbox: "Inbox", lanes: "Lanes", hosts: "Hosts" };
const GUTTER = 2;
const BAR = 10;

const MOVE = "[↑↓ j k] move  [enter] detail";
const SHELL = "[←→ tab] switch tab  [r] sync  [?] keys  [q] quit";
const PLAN_KEYS = "[u d] priority  [p] pause  [c] resume  [x] drop  [o] reopen  [w] rework  [a] after";
const HOST_KEYS = "[p] pause  [c] resume  [u d] move  [n] lanes  [a] assign  [x] remove";
const BACK = "[↑↓ j k] scroll  [space b] page  [g G] top, end  [q esc enter] back";
const FOOTER = {
  overview: `${MOVE}  ${SHELL}`,
  plans: `${MOVE}  ${SHELL}`,
  plansActs: `${PLAN_KEYS}  [n] draft  ${MOVE}  ${SHELL}`,
  inbox: `[1-9] answer  [n] note  ${MOVE}  ${SHELL}`,
  lanes: `${MOVE}  ${SHELL}`,
  hosts: `${MOVE}  ${SHELL}`,
  hostsActs: `${HOST_KEYS}  ${MOVE}  ${SHELL}`,
  note: "[enter] keep the note  [esc] cancel",
  prompt: "[enter] done  [esc] cancel",
  detail: BACK,
  plan: `${PLAN_KEYS}  [↑↓] scroll  [q] back`,
  host: `${HOST_KEYS}  [↑↓] scroll  [q] back`,
  hproject: `${HOST_KEYS}  [↑↓] scroll  [q] back`,
  item: `[p] priority  [t] tier  [↑↓ j k] scroll  [space b] page  [q esc enter] back`,
  help: "[q esc ?] back",
};

const HELP = [
  "Everywhere",
  "  → l tab          the next tab",
  "  ← h shift+tab    the tab before",
  "  ↑ k, ↓ j         move the mark",
  "  g, G             the first row, the last row",
  "  enter            the detail of the marked row: the item, the plan or the lane",
  "  r                sync with the store's remote now",
  "  ?                this list",
  "  q, ctrl+c        quit",
  "",
  "Inbox",
  "  1-9              answer the marked question with that option",
  "  n                write a note that goes with the answer; enter keeps it, esc cancels",
  "",
  "Plans, and the detail of a plan",
  "  u, d             priority: move the plan a row up, down",
  "  p, c             pause, resume (continue)",
  "  x, o             drop (asks first), reopen",
  "  w                rework: back to draft, with a note",
  "  a                after: add <ref> or rm <ref>, a plan, <plan>:<phase> or an id",
  "  n                a new draft plan from a title (Plans only)",
  "",
  "Hosts (when the machine file names a portfolio), and the detail of a host or of one of its projects",
  "  p, c             pause, resume the marked host, or the marked project on its host (asks for a reason)",
  "  u, d             move the marked project a row up, down in its host's order: sets the host's own priority",
  "  n                lanes: the most tasks the host works the project with, up to the lanes it has",
  "  a                assign a project to the marked host: <project> [lanes]",
  "  x                remove the marked project from its host (asks first)",
  "",
  "The detail of an item",
  "  p, t             set its priority, its tier; an empty value removes it",
  "",
  "In a detail",
  "  ↑ k, ↓ j         scroll a line",
  "  space, b         scroll a page down, up",
  "  g, G             the top, the end",
  "  q, esc, enter    back to the tab",
  "",
  "The console redraws from the local checkout every 5 s and syncs every 30 s.",
];

// Cuts a line that may carry colour codes to a width; the codes take no room.
export function clip(text, width) {
  let room = width;
  let out = "";
  let cut = false;
  for (const part of text.split(/(\u001b\[[\d;]*m)/)) {
    if (part.startsWith("\u001b[")) out += cut ? "" : part;
    else if (!cut) {
      const chars = [...part];
      if (chars.length > room) {
        out += `${chars.slice(0, Math.max(0, room - 1)).join("")}…`;
        cut = true;
      } else out += part;
      room -= chars.length;
    }
  }
  return cut && out.includes("\u001b[") ? `${out}\u001b[0m` : out;
}

// A long line of a detail continues on the next rows, under its own indent.
function wrapLine(line, width) {
  if ([...line].length <= width) return [line];
  const indent = " ".repeat(Math.min(/^\s*/.exec(line)[0].length + 2, Math.floor(width / 2)));
  const out = [];
  let row = "";
  for (const word of line.split(/(?<=\s)(?=\S)/)) {
    let rest = word;
    while ([...row].length + [...rest.trimEnd()].length > width) {
      if (row.trim()) {
        out.push(row.trimEnd());
        row = indent;
        continue;
      }
      const chars = [...rest];
      out.push(row + chars.slice(0, width - [...row].length).join(""));
      rest = chars.slice(width - [...row].length).join("");
      row = indent;
    }
    row += rest;
  }
  if (row.trim()) out.push(row.trimEnd());
  return out;
}

const refKey = (ref) => (ref ? `${ref.kind}:${ref.id}` : null);
const clamp = (n, max) => Math.max(0, Math.min(n, max));

function planRows(data, { width, colour }) {
  const s = styler(colour);
  const plans = data.dash.plans;
  if (!plans.length) return [{ text: s.dim("no plans"), ref: null }];
  const keyW = Math.min(24, Math.max(4, ...plans.map((p) => [...p.key].length)));
  return plans.map((p) => {
    const progress = p.nothingPlanned ? pad("nothing planned", BAR + 6) : `${bar(p.done.weight, p.inFlight.weight, p.total.weight, BAR)} ${String(p.percent).padStart(3)}%`;
    const parts = [pad(fit(p.key, keyW), keyW), pad(p.state, 8), progress, p.nothingPlanned ? "" : `${fmt(p.done.weight)}/${fmt(p.total.weight)}`, p.inFlight.count ? `${p.inFlight.count} in flight` : "", p.title && p.title !== p.key ? p.title : ""];
    const line = paintBar(fit(parts.filter((x) => x !== "").join("  "), width), s);
    return { text: isLive(p) ? line : s.dim(line), ref: { kind: "plan", id: p.key } };
  });
}

function laneRows(data, { width, colour }) {
  const s = styler(colour);
  const rows = [];
  if (!data.lanes.length) rows.push({ text: s.dim("no lane of this project is registered on this machine: lk lane create <name>"), ref: null });
  const nameW = Math.max(4, ...data.lanes.map((l) => [...l.name].length));
  for (const l of data.lanes) {
    const doing = l.item ? `holds ${l.item}` : l.kind === "dev" ? (l.busy ?? "free") : "idle";
    rows.push({ text: `${pad(l.name, nameW)}  ${pad(l.kind, 6)}  ${doing}  ${s.dim(l.path)}${l.title ? `  ${l.title}` : ""}`, ref: { kind: "lane", id: l.name } });
  }
  const hosts = hostsLines(data.dash.lanesAndHosts, { ago });
  if (hosts.length) rows.push({ text: "", ref: null }, { text: s.bold("Hosts"), ref: null });
  for (const h of hosts) {
    rows.push({ text: fit(`${h.machine}  ${h.summary}`, width), ref: null });
    for (const a of h.actors) rows.push({ text: s.dim(fit(`  ${a.actor}  ${a.now}  ${a.stat}`, width)), ref: null });
  }
  return rows;
}

function overviewRows(data, { width, colour }) {
  const refs = new Map();
  return renderDashboard(data.dash, { width, color: colour, refs })
    .split("\n")
    .map((text, i) => ({ text, ref: refs.get(i) ?? null }));
}

const ROWS = { overview: overviewRows, plans: planRows, lanes: laneRows, hosts: (data, opts) => hostTabRows(data.hosts, opts) };

// The rows of a list tab at a width: [{ text, ref }], ref null for a row that cannot be marked.
export function tabRows(tab, data, opts = {}) {
  return ROWS[tab](data, { width: 100, colour: false, ...opts });
}

function windowOf(lines, focus, height, first, last) {
  if (lines.length <= height) return lines;
  const top = focus < 0 || first ? 0 : last ? lines.length - height : clamp(focus - Math.floor(height / 2), lines.length - height);
  return lines.slice(top, top + height);
}

// The console without a terminal. load() returns { dash, entries, lanes, hosts }: the dashboard
// model, the inbox entries, the lanes of this machine and, with a portfolio, the hosts. answer() writes one answer and
// returns the line to show; detail(ref) returns { title, text } for a marked row. The TTY
// driver feeds keys, draws screens, calls refresh() and says with onSync() how to sync.
// act(action) makes one store change (see actions.mjs) and returns the line to show.
export function createConsole({ owner, load, answer, detail, act, tab = "overview" }) {
  let data = load();
  let sync = () => {};
  let size = { width: 100, height: 30, colour: false };
  const tabs = () => (data.hosts ? TABS : TABS.filter((t) => t !== "hosts"));
  const st = { tab: clamp(TABS.indexOf(tab), tabs().length - 1), cursor: { overview: 0, plans: 0, lanes: 0, hosts: 0 }, inbox: initialView(data.entries, owner), overlay: null, prompt: null, message: "" };
  const name = () => tabs()[st.tab];
  const inner = () => ({ width: Math.max(20, size.width - GUTTER), colour: size.colour });
  const marks = (tab) => tabRows(tab, data, inner()).map((r) => r.ref).filter(Boolean);
  const marked = () => (name() === "inbox" ? (st.inbox.entries[st.inbox.cursor] ? { kind: "item", id: st.inbox.entries[st.inbox.cursor].id } : null) : (marks(name())[st.cursor[name()]] ?? null));
  const page = () => Math.max(1, size.height - 4);
  const room = () => Math.max(1, page() - 2);
  const wrapped = () => st.overlay.lines.flatMap((l) => wrapLine(l, size.width));

  function reload() {
    const kept = Object.fromEntries(Object.keys(st.cursor).map((t) => [t, refKey(marks(t)[st.cursor[t]])]));
    const at = st.inbox.entries[st.inbox.cursor]?.id;
    data = load();
    st.tab = clamp(st.tab, tabs().length - 1);
    for (const t of Object.keys(st.cursor)) {
      const now = marks(t);
      const found = now.findIndex((r) => refKey(r) === kept[t]);
      st.cursor[t] = found >= 0 ? found : clamp(st.cursor[t], now.length - 1);
    }
    const found = data.entries.findIndex((e) => e.id === at);
    const notes = Object.fromEntries(Object.entries(st.inbox.notes).filter(([id]) => data.entries.some((e) => e.id === id)));
    st.inbox = { ...st.inbox, entries: data.entries, notes, cursor: found >= 0 ? found : clamp(st.inbox.cursor, data.entries.length - 1) };
    if (st.inbox.mode === "note" && found < 0) st.inbox = { ...st.inbox, mode: "browse", draft: "" };
  }

  function refresh() {
    try {
      reload();
    } catch (e) {
      st.message = `not redrawn: ${e.message}`;
    }
  }

  function inboxKey(key) {
    const { view, action } = reduce(st.inbox, key);
    st.inbox = { ...view, message: "" };
    st.message = view.message;
    if (action?.type !== "answer") return;
    try {
      st.message = answer(action.id, action.key, action.note);
    } catch (e) {
      st.message = `${action.id}: ${e.message}`;
    }
    refresh();
  }

  function scroll(key) {
    const o = st.overlay;
    const max = Math.max(0, wrapped().length - room());
    const by = { up: -1, k: -1, down: 1, j: 1, space: room(), pagedown: room(), b: -room(), pageup: -room() }[key.name];
    if (key.name === "g" && !key.shift && key.ch !== "G") o.top = 0;
    else if (key.name === "home") o.top = 0;
    else if (key.ch === "G" || key.name === "end") o.top = max;
    else if (by !== undefined) o.top = clamp(o.top + by, max);
  }

  function open() {
    const ref = marked();
    if (!ref) return;
    try {
      const d = detail(ref);
      st.overlay = { kind: "detail", ref, title: d.title, lines: d.text.split("\n"), top: 0 };
    } catch (e) {
      st.message = e.message;
    }
  }

  function perform(action) {
    let said;
    try {
      said = act(action);
    } catch (e) {
      said = e.message;
    }
    refresh();
    st.message = said;
    if (st.overlay?.kind !== "detail") return;
    try {
      st.overlay.lines = detail(st.overlay.ref).text.split("\n");
    } catch {
      st.overlay = null;
    }
  }

  const ask = (label, done) => (st.prompt = { label, draft: "", done });

  function promptKey(key) {
    const p = st.prompt;
    if (key.name === "escape") st.prompt = null;
    else if (key.name === "backspace") p.draft = [...p.draft].slice(0, -1).join("");
    else if (key.name === "return" || key.name === "enter") {
      st.prompt = null;
      const action = p.done(p.draft.trim());
      if (typeof action === "string") st.message = action;
      else if (action) perform(action);
    } else if (!key.ctrl && PRINTABLE.test(key.ch)) p.draft += key.ch;
  }

  function planKey(ch, id) {
    const move = { p: "pause", c: "resume", o: "reopen" }[ch];
    if (move) perform({ type: "move", id, verb: move });
    else if (ch === "u" || ch === "d") {
      const value = planPriority(data.dash.plans, id, ch === "u" ? -1 : 1);
      if (value === undefined) st.message = ch === "u" ? `${id} is the first plan` : `${id} cannot move down: no plan with a priority is below it`;
      else perform({ type: "priority", id, value });
    } else if (ch === "x") ask(`drop ${id}? y to drop`, (text) => (text === "y" ? { type: "move", id, verb: "drop" } : `${id} not dropped`));
    else if (ch === "w") ask(`rework ${id}, a note`, (note) => ({ type: "move", id, verb: "rework", note }));
    else if (ch === "a") {
      ask(`${id} after: add <ref> or rm <ref>`, (text) => {
        const [verb, ref, ...extra] = text.split(/\s+/);
        return ["add", "rm"].includes(verb) && ref && !extra.length ? { type: "after", id, verb, ref } : "after: add <ref> or rm <ref>";
      });
    } else return false;
    return true;
  }

  function itemKey(ch, id) {
    if (ch === "p") ask(`${id} priority`, (value) => ({ type: "priority", id, value: value === "" ? null : value }));
    else if (ch === "t") ask(`${id} tier`, (value) => ({ type: "tier", id, value }));
    else return false;
    return true;
  }

  function hostKey(ch, ref) {
    const [host, project] = ref.id.split("/");
    const h = hostOfRef(data, ref);
    if (!h) return false;
    const scope = project ? `${host}/${project}` : host;
    if (ch === "p") ask(`pause ${scope}, a reason`, (reason) => ({ type: "hostPause", host, project, reason }));
    else if (ch === "c") perform({ type: "hostResume", host, project });
    else if (ch === "a") {
      ask(`assign to ${host}: <project> [lanes]`, (text) => {
        const [name, lanes, ...extra] = text.split(/\s+/);
        if (!name || extra.length || (lanes !== undefined && !/^[1-9]\d*$/.test(lanes))) return "assign: <project> [lanes], lanes a whole number of 1 or more";
        return { type: "hostAssign", host, project: name, lanes: lanes === undefined ? undefined : Number(lanes) };
      });
    } else if (["u", "d", "x", "n"].includes(ch) && !project) st.message = `${ch} works on a project: mark one of ${host}'s`;
    else if (ch === "u" || ch === "d") {
      const to = moveTarget(h.projects, project, ch === "u" ? -1 : 1);
      if (to.why) st.message = to.why;
      else perform({ type: "hostMove", host, project, value: to.value });
    } else if (ch === "x") ask(`remove ${project} from ${host}? y to remove`, (text) => (text === "y" ? { type: "hostRemove", host, project } : `${project} not removed`));
    else if (ch === "n") ask(`${scope} lanes`, (text) => (/^[1-9]\d*$/.test(text) ? { type: "hostLanes", host, project, value: Number(text) } : "lanes: a whole number of 1 or more"));
    else return false;
    return true;
  }

  // The keys that change the store: a plan on the Plans tab or in its detail, an item in its detail.
  function actionKey(key) {
    if (!act || key.ctrl) return false;
    const ref = st.overlay ? (st.overlay.kind === "detail" ? st.overlay.ref : null) : name() === "plans" || name() === "hosts" ? marked() : null;
    if (!st.overlay && name() === "plans" && key.ch === "n") {
      ask("new draft, its title", (title) => (title ? { type: "draft", title } : "no draft: a title is needed"));
      return true;
    }
    if (ref?.kind === "plan") return planKey(key.ch, ref.id);
    if (ref?.kind === "host" || ref?.kind === "hproject") return hostKey(key.ch, ref);
    if (ref?.kind === "item" && st.overlay) return itemKey(key.ch, ref.id);
    return false;
  }

  function step(key) {
    if (key.ctrl && key.name === "c") return false;
    const enter = key.name === "return" || key.name === "enter";
    if (st.prompt) {
      promptKey(key);
      return true;
    }
    if (st.overlay) {
      st.message = "";
      if (actionKey(key)) return true;
      const back = key.name === "q" || key.name === "escape" || (st.overlay.kind === "detail" ? enter : key.ch === "?");
      if (back) st.overlay = null;
      else scroll(key);
      return true;
    }
    if (name() === "inbox" && st.inbox.mode === "note") {
      inboxKey(key);
      return true;
    }
    st.message = "";
    if (key.name === "q") return false;
    if (actionKey(key)) return true;
    if (key.ch === "?") st.overlay = { kind: "help", title: "Keys", lines: HELP, top: 0 };
    else if (key.name === "tab" ? !key.shift : key.name === "right" || key.name === "l") st.tab = (st.tab + 1) % tabs().length;
    else if (key.name === "tab" || key.name === "left" || key.name === "h") st.tab = (st.tab + tabs().length - 1) % tabs().length;
    else if (enter) open();
    else if (key.name === "r") {
      sync();
      st.message = "syncing";
    } else if (name() === "inbox") {
      if (key.name === "escape") return true;
      if (key.ch === "G" || key.name === "end") st.inbox = { ...st.inbox, cursor: Math.max(0, st.inbox.entries.length - 1) };
      else if (key.name === "g" || key.name === "home") st.inbox = { ...st.inbox, cursor: 0 };
      else inboxKey(key);
    } else {
      const last = marks(name()).length - 1;
      const at = st.cursor[name()];
      const by = { up: -1, k: -1, down: 1, j: 1 }[key.name];
      if (key.ch === "G" || key.name === "end") st.cursor[name()] = Math.max(0, last);
      else if (key.name === "g" || key.name === "home") st.cursor[name()] = 0;
      else if (by !== undefined) st.cursor[name()] = clamp(at + by, last);
    }
    return true;
  }

  function body() {
    const tab = name();
    const s = styler(size.colour);
    if (tab === "inbox") {
      const lines = renderInbox(st.inbox, { width: size.width, colour: size.colour, interactive: true, keys: false }).split("\n");
      const focus = lines.findIndex((l) => l.replace(/\u001b\[\d+m/g, "").startsWith("› "));
      return { lines, focus, first: st.inbox.cursor === 0, last: false };
    }
    const rows = tabRows(tab, data, inner());
    const refs = rows.map((r) => r.ref).filter(Boolean);
    const want = refs[st.cursor[tab]] ?? null;
    const focus = want ? rows.findIndex((r) => r.ref === want) : -1;
    return { lines: rows.map((r, i) => `${i === focus ? s.cyan("› ") : "  "}${r.text}`), focus, first: st.cursor[tab] === 0, last: st.cursor[tab] === refs.length - 1 };
  }

  function screen(opts = {}) {
    size = { ...size, ...opts };
    const s = styler(size.colour);
    const height = page();
    const bar = tabs().map((t, i) => {
      const label = t === "inbox" && data.entries.length ? `${TITLE[t]} ${data.entries.length}` : TITLE[t];
      return i === st.tab ? s.bold(s.cyan(`[${label}]`)) : ` ${label} `;
    }).join(" ");
    let lines;
    let keys;
    if (st.overlay) {
      const o = st.overlay;
      const all = wrapped();
      o.top = clamp(o.top, Math.max(0, all.length - room()));
      const more = all.length > room() ? `  ${o.top + 1}-${Math.min(all.length, o.top + room())} of ${all.length}` : "";
      lines = [s.bold(fit(`${o.title}${more}`, size.width)), "", ...all.slice(o.top, o.top + room())];
      keys = (act && o.kind === "detail" && FOOTER[o.ref.kind]) || FOOTER[o.kind];
    } else {
      const b = body();
      lines = windowOf(b.lines, b.focus, height, b.first, b.last);
      keys = name() === "inbox" && st.inbox.mode === "note" ? FOOTER.note : (act && FOOTER[`${name()}Acts`]) || FOOTER[name()];
    }
    if (st.prompt) keys = FOOTER.prompt;
    while (lines.length < height) lines.push("");
    return [bar, "", ...lines.slice(0, height), st.prompt ? `${st.prompt.label}: ${st.prompt.draft}_` : st.message, s.dim(keys)].map((l) => clip(l, size.width)).join("\n");
  }

  return {
    state: () => ({ tab: name(), cursor: Object.fromEntries(tabs().filter((t) => t in st.cursor).map((t) => [t, st.cursor[t]])), marked: marked(), inbox: st.inbox, overlay: st.overlay, prompt: st.prompt, message: st.message }),
    screen,
    step,
    refresh,
    say: (message) => (st.message = message),
    onSync: (fn) => (sync = fn),
    // One tab as plain text, for an output that is not a terminal.
    print(tab, opts = {}) {
      if (tab === "inbox") return renderInbox(st.inbox, { ...opts, interactive: false });
      return tabRows(tab, data, opts).map((r) => r.text).join("\n");
    },
  };
}
