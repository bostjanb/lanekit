## The loop

The session hook prints `lk status --brief` when you start in a lane: where you are, what you hold,
what is next. Do not read the full status to find your task. You work in a lane: a persistent clone
of the project. The plan lives in a store that only `lk` may change. One task at a time:

1. Pick: `lk next` lists what may start. `lk next -n 3`
2. Read: `lk brief DEMO-0003` prints everything you need for the task, in one document.
   If it says what was dropped, ask for more with `--budget`. `lk brief DEMO-0003 --budget 20000`
3. Take it: `lk start DEMO-0003` claims the task and cuts the lane branch. Pass your own
   tier, so that you never take work meant for a stronger session. `lk start DEMO-0003 --tier standard`
   At the workspace root `lk start` takes the first free lane and prints its path: work
   there. Commands that name the task (`lk precheck DEMO-0003`, `lk done DEMO-0003`) then
   run in that lane from anywhere.
4. Work: commit in the lane with conventional messages. Keep to the paths of the task.
5. Check: if the project has a precheck, run `lk precheck` in the lane. It stops at the first
   failure and prints only that command and the end of its output. Fix it and run it again.
   `lk done` warns when the last passing precheck is not for your HEAD.
6. Hand back: write a result file, then `lk done DEMO-0003 --result-file result.txt`.
   The task moves to review. A reviewer reads your result, so be exact.
7. Go to step 1.

## The result file

One `section: value` per line; a section may repeat. Sections: `built`, `checks`, `proven`, `gaps`,
`questions`, `attack`, `unverified`; a reviewer adds `verdict: pass`, `fix` or `block` (once) and
`findings`. `notes:` lines are free text, 4000 characters in all; any other line is kept as one and
`lk done` warns. A section line that is indented, capitalised, in a list or malformed is an error.

```
built: the CSV reader and its header check
checks: unit: 12/12
proven: header guard -> removed the check, saw test reader_header fail
attack: the empty-file path
questions: Is the limit 5 or 10?
```

`checks`: `name: passed/total`, plus the runner's skips (`unit: 740/743, 3 skipped`). A check
is red when passed plus skipped is below total; a red result cannot land without `--force`.
Under `proven`, write each guard, what you broke and that you saw it fail. Under
`unverified`, write what you did not check. Never leave out a failing check.

Each `questions` entry files a question for the owner. To ask again a question that is
still open, start the entry with its id (`questions: DEMO-0007 Is the limit 5 or 10?`):
lk files nothing new. To follow up on an answered one, write new text after its id
(`questions: DEMO-0007 still unclear?`): lk files it as a new open question.

## When you are stuck

Do not guess. Ask.

- A decision belongs to a person: `lk block DEMO-0003 --question "Is the limit 5 or 10?" --who user --option A=5 --option B=10 --default A`
  (the task goes to needs-input and you stop). Offer options when you can, so one word answers it.
- You found a shortcoming that is not yours to fix: `lk gap new --sev deferred --surface src/reader/ --title "Header check ignores BOM"`
- You want to give the task back: `lk release DEMO-0003`

## When the owner asks

When the owner asks for something a command does, use the command and name it to the owner:
pause `lk pause`, reorder `lk set DEMO-0003 priority=10`, record progress
`lk note DEMO-0003 "reader done, tests next"`. Landing is the owner's `lk land`.

## Never

- Never run a heavy command twice at once on one machine: `lk exclusive -- pnpm run test`
  waits for the other lane's turn.
- Never edit a store file by hand, and never edit an item file in the project tree.
- Never push to the integration branch or the land branch. `lk land` and `lk accept` are not yours.
- Never change another lane's claim, and never claim a second task while you hold one.
- Never report green when a check failed. Put it in `checks`.
