# lanekit — specification, v0 (store and items)

lanekit coordinates work on a project across lanes (persistent clones) and machines. This
version covers the planning store and the item commands. Lanes, landing, service control
and the unattended runner come later and must not be built now.

Hard rules:

- Node >= 22, ES modules, **no dependencies**, no build step. Tests use `node:test`.
- The kit holds no project data. Nothing in code, tests or docs names a real project,
  client or company; examples use `demo` / `DEMO`.
- Smallest correct thing: no plugin system, no abstraction without two users.
- No comments unless the why is non-obvious.

## Layout

```
bin/lk.mjs            entry; parses argv, dispatches, sets the exit code
src/frontmatter.mjs   parse/serialise the restricted frontmatter
src/config.mjs        project + machine config
src/git.mjs           thin wrappers over `git` (execFile, never a shell string)
src/store.mjs         store checkout, sync, commit-and-push with retry
src/items.mjs         load, validate, graph helpers
src/eligibility.mjs   which items a lane may take
src/commands/*.mjs    one file per command
test/*.test.mjs
README.md             what it is, install, config, commands, item format
```

## Configuration

**Project file** `lanekit.json`, found by walking up from the working directory
(`--project <dir>` overrides):

```json
{
  "project": "demo",
  "idPrefix": "DEMO",
  "store": { "remote": "git@example.com:me/demo-planning.git", "branch": "main" },
  "gaps": { "dir": "docs/gaps", "prefix": "GAP" },
  "integrationBranch": "main",
  "gate": ["npm test"],
  "services": {},
  "stamps": {}
}
```

`project`, `idPrefix` and `store.remote` are required; `store.branch` defaults to `main`.
`gaps` is optional. `integrationBranch`, `gate`, `services`, `stamps` are accepted and
ignored in v0. Any other top-level key is an error naming the key.

**Machine file** `~/.config/lanekit/machine.json` (env `LANEKIT_MACHINE` overrides the
path), optional in v0:

```json
{ "machine": "laptop", "actor": "laptop", "maxActiveLanes": 2,
  "projects": [ { "name": "demo", "path": "~/dev/demo", "priority": 1 } ] }
```

v0 reads only `actor` (the default for `--as`; falls back to the hostname).

**Store checkout**: `$LANEKIT_HOME/stores/<project>` with `LANEKIT_HOME` defaulting to
`~/.local/share/lanekit`. The kit clones it on first use. Tests set `LANEKIT_HOME` and
`LANEKIT_MACHINE` to temp paths and use local bare repos as remotes.

## Store layout

```
items/DEMO-0001.md     tasks and questions
plans/<key>.md         plans (key is a lowercase slug)
counters.json          {"DEMO": 12, "GAP": 40}  — last allocated number per prefix
archive/               anything; ignored by the kit
```

## Item files

Markdown with a frontmatter block between `---` lines, then a free body.

Restricted frontmatter (not YAML): one `key: value` per line. A value is a bare scalar,
a double-quoted string (`\"` and `\\` escapes), or an inline list `[a, "b, c", d]`. No
nesting, no multi-line values. The serialiser quotes a string only when needed (leading
or trailing space, starts with `[` or `"`, contains `: ` or ` #`, is empty, or — inside a
list — contains `,` or `]`). Parse then serialise must preserve key order and the body
byte for byte. A malformed line is an error with file and line number.

| Key | Kinds | Rule |
| --- | --- | --- |
| `id` | all | required; equals the file name without `.md`. Tasks and questions: `<idPrefix>-<4+ digits>`. Plans: the slug |
| `kind` | all | `task`, `question` or `plan` |
| `title` | all | required, non-empty |
| `state` | all | task: `open`, `claimed`, `needs-input`, `review`, `landed`, `dropped`. question: `open`, `answered`, `dropped`. plan: `proposed`, `active`, `waiting`, `done`, `dropped` |
| `plan` | task, question | optional; must name an existing plan |
| `phase` | task, question | optional string; if the plan lists `phases`, must be one of them |
| `phases` | plan | optional list of phase keys, in order |
| `depends_on` | task, question, plan | list of ids: store items, plans, or gap ids |
| `waits_on` | all | optional free string naming who must act (`user`, `client`, …) |
| `lane` | task | `dev`, `server` or `any`; default `any` |
| `stamp` | task | optional string, recorded only |
| `paths` | task | list of repo paths the task owns; a directory ends in `/` |
| `closes` | task | list of gap ids, recorded only |
| `exit` | task, plan | optional string |
| `priority` | task | integer, default 50, lower runs first |
| `claimed_by`, `claimed_at` | task | set by `claim`, removed by `release` and when the task leaves `claimed` for `open` |
| `created` | all | ISO date, set by `new` |

An unknown key is a `check` error.

**Gaps** live in the project repo, not the store, when `gaps` is configured:
`<gaps.dir>/<id>.md` is an open gap and `<gaps.dir>/closed/<id>.md` a closed one, each
with frontmatter in the same restricted format carrying at least `id`. The kit only reads
them, and only for id and open/closed.

**Resolved** means: task `landed`; question `answered`; plan `done`; gap closed.
`dropped` is not resolved.

## Sync and writes

Every command starts with `sync` (skippable with `--offline` for read commands):

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. `git pull --rebase`. On conflict: abort the rebase and fail, naming the files.
3. Push if ahead.

Every write is one commit pushed immediately. If the push is rejected: reset hard to the
remote branch, re-read, re-validate the operation against the new state and retry, at
most 3 times. An operation that is no longer valid after the re-read fails with a clear
message and exit code 2 (for `claim`: `lost race: <id> is claimed by <actor>`).

Id allocation (`new`, `id`) bumps `counters.json` in the same commit as the files it
creates, so the same retry rule makes ids unique across machines.

Commit messages: `<verb>(<id>): <title or note>`, e.g. `claim(DEMO-0007): server-1`.

## Eligibility

A task is eligible for lane kind L when all hold:

- `state` is `open`;
- every `depends_on` id is resolved (an unknown id is not resolved);
- `waits_on` is empty;
- `lane` is `any` or L (no L given: any lane);
- its `paths` do not overlap the `paths` of any task in state `claimed` or `review`.

Two paths overlap when they are equal or one is a directory prefix of the other on a path
segment boundary (`src/a/` overlaps `src/a/b.ts`; `src/a` does not overlap `src/ab`). A
path without a trailing `/` is still treated as a possible directory prefix on a segment
boundary. A task with no `paths` overlaps nothing.

Order: `priority` ascending, then the plan's `phases` order where both tasks share a
plan, then id number ascending.

## Commands

All take `--json` for machine output and `--project <dir>`. Exit codes: 0 ok, 1 usage or
validation error, 2 operation refused (lost race, not eligible, wrong state).

| Command | Does |
| --- | --- |
| `lk store init` | Creates the layout and `counters.json` in an empty remote; refuses if `items/` exists |
| `lk sync` | Runs sync only |
| `lk status [--plan <key>]` | Per plan: state, then per phase the counts by state and each non-resolved item (`id state title`, plus `waits_on` and unresolved dependencies). Items with no plan last |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks (default 5) with stamp and paths |
| `lk inbox [--who <name>]` | Open questions and `needs-input` tasks, filtered by `waits_on` when `--who` is given, each with the count of items that transitively depend on it, most-blocking first |
| `lk graph [--plan <key>]` | Mermaid `flowchart LR` of items and dependency edges, one class per state, to stdout |
| `lk show <id>` | Prints the file |
| `lk new <task\|question\|plan> --title … [--id <slug> for plans] [--plan --phase --depends a,b --waits-on --lane --stamp --paths a,b --closes a,b --exit --priority --body <text>]` | Creates the item, prints its id |
| `lk new --batch <file.json>` | Creates many items in one commit. Entries are objects with the same fields plus an optional `ref`; `depends_on` may name another entry's `ref`, replaced by its allocated id. Prints a ref → id map |
| `lk id <PREFIX> [-n N]` | Allocates N ids (default 1) for a prefix and prints them; used for gap ids |
| `lk claim <id> [--as <actor>]` | Requires eligibility; sets `claimed`, `claimed_by`, `claimed_at` |
| `lk release <id>` | `claimed` → `open`, clears the claim |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]` | `claimed` → `review`, or `claimed`/`review` → `landed` with `--landed`; appends a run record |
| `lk block <id> --question <text> [--who <name>]` | `claimed` → `needs-input`, sets `waits_on` (default `user`), appends the question to the body |
| `lk ask --title … --who <name> [--blocks a,b] [--body …]` | Creates a question with `waits_on`, and adds it to `depends_on` of each `--blocks` item, in one commit |
| `lk answer <id> <text>` | Question → `answered` with the answer appended and `waits_on` cleared; or a `needs-input` task → `open` with the answer appended and `waits_on` cleared |
| `lk set <id> <key>=<value>…` | Edits frontmatter keys, validated like `check` |
| `lk check` | Validates everything; lists every defect; exit 1 if any |

A run record is appended under a `## Runs` heading (created once) as one list line:
`- <ISO time> <actor> <new state> commits=<range> result=<text> — <note>`, omitting absent
parts.

`check` reports: malformed frontmatter; unknown or missing keys; id not matching the file
name; duplicate ids; a state invalid for the kind; unknown `plan` or `phase`; a dependency
on an unknown id; a dependency cycle (print the cycle); a non-resolved item depending on a
`dropped` one; two `claimed`/`review` tasks with overlapping paths; a counter lower than
the highest allocated number of its prefix; a `claimed` task without `claimed_by`.

## Tests

Each of these must exist and must have been seen failing once against a deliberately
broken implementation (restore afterwards; say in the report which you injected):

- frontmatter round trip, including quoting edge cases and a malformed line;
- config: unknown top-level key rejected;
- path overlap truth table, including the segment-boundary cases;
- eligibility: each of the five conditions, one test each;
- claim race: two checkouts of one bare remote (two `LANEKIT_HOME`s) claim the same task;
  exactly one succeeds, the other exits 2 with the lost-race message, and the remote
  holds one claim commit;
- id race: two checkouts each run `new` against the same remote state; ids differ and
  `counters.json` matches;
- `new --batch` with refs;
- `check`: one test per defect listed above, asserting the specific message;
- `ask --blocks` then `answer` makes the blocked task eligible;
- `inbox` ordering by transitive dependents;
- sync commits manual edits and survives a remote that moved.
