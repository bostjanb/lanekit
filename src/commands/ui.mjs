import readline from "node:readline";
import { colourWanted, widthOf } from "../term.mjs";
import { createSession, entryOf, oldestFirst, toKey } from "../ui/inbox.mjs";
import { answerItem, answerText } from "./answer.mjs";
import { digestItems } from "./inbox.mjs";

export const meta = {
  usage: "lk ui [--who <name>]",
  summary: "Answer the questions that wait on you in the terminal; without a terminal, print them",
  mode: "write",
  options: { who: { type: "string" } },
};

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

function drive(session, input, output) {
  return new Promise((resolve) => {
    const opts = () => ({ width: widthOf(output), colour: colourWanted(output) });
    const draw = () => output.write(`\u001b[2J\u001b[H${session.screen(opts())}\n`);
    const onKey = (ch, key) => {
      if (session.step(toKey(ch, key))) return draw();
      input.off("keypress", onKey);
      input.setRawMode(false);
      input.pause();
      resolve();
    };
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", onKey);
    input.resume();
    draw();
  });
}

export async function run(ctx) {
  const session = sessionFor(ctx);
  if (!process.stdin.isTTY || !process.stdout.isTTY || ctx.values.json) return { text: session.print({ width: widthOf(process.stdout) }), json: session.view().entries };
  await drive(session, process.stdin, process.stdout);
  return { text: null, json: null };
}
