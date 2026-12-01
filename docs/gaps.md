# Gaps

Optional. A gap is a known shortcoming, recorded as a file next to the code it concerns: what is missing, what is safe to do anyway, and what would close it. Gaps live in the project repository, not in the store, so a gap changes in the same commit as the code.

## Turn it on

```
lk config set gaps '{"dir":"docs/gaps","prefix":"GAP"}'
```

An open gap is `<dir>/<id>.md`, a closed one `<dir>/closed/<id>.md`. The setting lives in the store, so `lk config set` writes it there. A project without a `gaps` block sees nothing of this page, and each gap command refuses with `no gap register: set it with lk config set gaps ...` and the same JSON. A project whose settings are still in `lanekit.json` gets a refusal from `lk config set` instead: run `lk config migrate` first.

## A gap file

```
---
id: GAP-0001
sev: deferred
surface: [src/parser/]
verified: 2026-01-15
---

## Gap

The parser skips rows that have a trailing comma.

## Safe to do anyway

Read files without trailing commas.

## Closed by

A parser test with a trailing comma passes.
```

`sev` is `blocking`, `deferred` or `watch`. `surface` lists the paths the gap concerns. `verified` is the date you last confirmed the gap against the code. The three sections are short summaries; an optional `## Detail` section at the end holds anything else.

## Commands

```
$ lk gap new --sev deferred --surface src/parser/ --title "The parser skips rows that have a trailing comma." --safe "Read files without trailing commas." --closed-by "A parser test with a trailing comma passes."
docs/gaps/GAP-0001.md
GAP-0001 created; lk does not commit it: add it to the change it belongs to
$ lk gap list src/parser/read.js
GAP-0001  deferred  The parser skips rows that have a trailing comma.
  safe: Read files without trailing commas.
$ lk gap check
ok: 1 open and 0 closed gaps, 0 warning(s)
```

| Command | What it does |
| --- | --- |
| `lk gap new` | writes a new gap file. It asks the store for the id, so no other lane or machine gets the same one |
| `lk gap list [path]` | the open gaps, or those whose surface covers the path |
| `lk gap show <id>` | one gap |
| `lk gap verify <id>` | sets `verified` to today |
| `lk gap close <id> --note "<what proved it>"` | moves the file to `closed/`, adds `closed: <date>` and a `## What proved it` section |
| `lk gap check` | validates every gap file |

The commands change the working tree and never commit: the gap file belongs to the change you are making. Inside a lane they work on that lane's checkout, whether or not it has a `lanekit.json`; at the workspace root, on the main checkout. A workspace without a main checkout refuses `lk gap new` and `lk gap close` at its root and names the free lane, and `lk gap list`, `show` and `check` read the work branch as a lane last fetched it.

## Gaps and tasks

A task can depend on a gap (`depends_on: [GAP-0001]` waits until it is closed) or close one (`closes: [GAP-0001]`). `lk brief` lists the open gaps that touch the task's paths. `lk land`, `lk accept` and `lk done --landed` remind you of every gap the task closes that is still open, and `lk check` warns about a landed task whose gap is still open.

A task's `paths` may not cover the whole gaps folder (`docs/gaps/`, `docs/` or `.`), or no two tasks could add a gap at the same time: name the gap files the task changes.

With `run.whenIdle.gaps` the [worker](worker.md) closes a few gaps when nothing else is eligible.

## Where gaps show

The dashboard gets a Gaps section: open gaps by severity, the blocking ones by name, how many were not re-verified, and how many were opened and closed in the last 14 days. `lk report` adds the counts and the blocking gaps, `lk portfolio` the number of blocking gaps per project.

These views read the register from the work branch as last fetched, not from the working tree, so every lane shows the same gaps.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `dir`, `prefix` | required | the folder from the top of the repository, and the prefix of the ids |
| `severities` | `["blocking", "deferred", "watch"]` | the severities, the most severe first |
| `blocking` | `["blocking"]` | the severities that count as blocking |
| `staleDays` | 60 | an open gap verified longer ago is shown as not re-verified |
| `limits` | none | the most characters per section: `gap`, `safeToDoAnyway`, `closedBy`, `whatProvedIt`, `detail` |
| `tags` | any | the allowed surface tags |

Five stricter rules, all off by default:

| Key | When on |
| --- | --- |
| `surfaceMustExist` | a surface path missing from the working tree is an error, not a warning |
| `surfaceNotIgnored` | a surface path that git ignores is an error |
| `idMinDigits` | the number in an id has at least that many digits; `lk gap new` pads to it |
| `closedRequires` | sections a closed gap must have, such as `["What proved it"]`; `lk gap close` then needs `--note` |
| `strictFiles` | any other file in the gap folders is an error, except the names in `allow` (default `["README.md"]`) |
