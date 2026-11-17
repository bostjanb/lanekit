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
`gaps` is optional. `integrationBranch`, `landBranch`, `gate`, `services`, `stamps` are accepted and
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
`<gaps.dir>/<id>.md` is an open gap and `<gaps.dir>/closed/<id>.md` a closed one, for
files named `<gaps.prefix>-*.md`. The kit only reads the file names.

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
| `lk new --batch <file.json>` | Creates many items in one commit. Entries are objects with the same fields plus an optional `ref` and an optional `state` (for imports); `depends_on` may name another entry's `ref`, replaced by its allocated id. Prints a ref → id map |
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

# v1 — lanes, services, landing

v0 rules stand. v1 adds lanes (persistent checkouts of the project), service control and
landing. Still no runner, no status page.

## Configuration added

Project file, all optional unless a command needs them (then a missing key is a usage
error naming the key):

```json
{
  "integrationBranch": "main",
  "landBranch": "land",
  "lane": { "setup": ["npm ci"], "copy": [".env"] },
  "gate": ["npm test"],
  "services": { "up": ["docker compose up -d"], "down": ["docker compose stop"] }
}
```

Every command string runs through `sh -c` with the lane directory as cwd, inherits stdio,
and has `{lane}` replaced by the lane name and `{base}` replaced by `origin/<landBranch>`
(for `lk land --to X`, by `origin/X`). `stamps` stays accepted and ignored.

`landBranch` (string, default `integrationBranch`) is the branch all landing goes through.
A human merges `landBranch` into `integrationBranch` by merge request. Wherever v1 and v2
say "the integration branch" for a lane to start from, rebase onto or push to, read
`landBranch`. When `landBranch` differs from `integrationBranch`, nothing in lanekit pushes
to `integrationBranch`: `lk land --to <integrationBranch>` is refused (exit 2). Bare `lk`
prints `<landBranch> is N commit(s) ahead of <integrationBranch>` (from the remote-tracking
refs; omitted when they are the same branch or either ref is missing).

Machine file gains:

```json
{ "machine": "laptop", "user": "user", "maxActiveLanes": 2,
  "lanes": [ { "project": "demo", "name": "a", "path": "~/dev/demo-lane-a", "kind": "dev" } ] }
```

`kind` is `dev` or `server` (default `dev`). `user` (default `user`) is the `--who` used
by the bare `lk`. The kit rewrites this file when lanes are added or removed, keeping
unknown keys and 2-space JSON. Lane names match `^[a-z0-9]+$`.

**Current lane**: the registered lane of this project whose path equals or contains the
working directory (realpath on both sides). The lane's actor is `<machine>:<lane>`, and
it replaces the default `--as` whenever a command runs inside a lane.

**Machine state** `$LANEKIT_HOME/state.json`: `{ "activeProject": "demo" | null }`.

## Commands added

| Command | Does |
| --- | --- |
| `lk` (no command) | Current lane and its claimed item if any; then per plan one line (`key [state] open=N claimed=N review=N`); then the first 10 inbox lines for `user` and the total |
| `lk lane add <name> [--path <dir>] [--kind dev\|server]` | Registers an existing checkout (default: the project directory) as a lane. Refuses a duplicate name or path |
| `lk lane create <name> [--kind …] [--path <dir>]` | Clones the project's `origin` URL to `<project dir>-lane-<name>` (or `--path`), copies each `lane.copy` file from the project directory if it exists there, runs `lane.setup` in the clone, registers the lane. A failed setup leaves the clone unregistered and says so |
| `lk lane list` | Lanes of this project: name, kind, path, branch, claimed item |
| `lk lane remove <name>` | Unregisters. Refuses while the lane has a claimed task. Never deletes the directory |
| `lk up` / `lk down` | Runs `services.up` / `services.down` and records/clears `activeProject`. `up` while another project is active: runs that project's `down` first (its path comes from the machine file's `projects`), unless a task in that project's store is claimed by an actor of this machine — then refuse (exit 2) naming the task. `up` when already active for this project still runs the commands (they must be idempotent) |
| `lk start [<id>]` | Inside a lane only. Refuses (exit 2) when: the lane already has a claimed task; the number of tasks claimed by `<machine>:*` in this store is already `maxActiveLanes`; the working tree is dirty; the local branch `lane/<name>` has commits not in `origin/<landBranch>`. Otherwise: fetch, pick `<id>` or the first task eligible for the lane's kind (none: exit 2 `no eligible tasks`, nothing changed), run `lk up` if `services.up` is configured, `git checkout -B lane/<name> origin/<landBranch>`, and only then claim the task, then print the item file. The claim is last so that a failing `up` or checkout can never leave a task claimed |
| `lk land [--no-item] [--to <branch>]` | See below |
| `lk help`, `lk --help`, `lk <command> --help` | Print the usage of all commands or one. Every command module exports `meta.usage` and `meta.summary`; help is generated from them (one source of truth) |

## Landing

`lk land` runs inside a lane. Target branch T is `--to` or `landBranch`.

1. The lane must have exactly one claimed task, unless `--no-item`. Dirty working tree:
   refuse.
2. Take the machine-wide lock `$LANEKIT_HOME/locks/land.lock` (contains the pid; a lock
   whose pid is not alive is stale and is replaced). Held by a live pid: exit 2
   `another landing is running (pid N)`. Always released on exit, including on failure.
3. Fetch. If `origin/T` exists, rebase onto it; on conflict abort the rebase and exit 2
   naming the files. If HEAD equals `origin/T`: exit 2 `nothing to land`.
4. Run each `gate` command in order. First non-zero exit: exit 2 naming the command;
   nothing is pushed.
5. `git push origin HEAD:refs/heads/T`, never forced. Rejected because T moved: back to
   step 3, at most 3 rounds in all (the gate runs again each round). Any other push
   failure: exit 1 with git's message.
6. With an item: mark it landed exactly as `lk done <id> --landed --commits
   <old origin/T>..<HEAD>` does (new branch: just `<HEAD>`).
7. If no task in this store is claimed by `<machine>:*` any more, run `lk down`.

Prints the landed range and the target branch.

## Tests added

Same rule: each seen failing once against a broken implementation. Use temp dirs, local
bare repos for both the project remote and the store, gate commands such as `true`,
`false` and `test -f marker`.

- current-lane resolution: inside, at the root, outside, and a sibling directory whose
  name shares the prefix;
- `lane create`: clone exists, copy file copied, setup ran in the clone, registry updated;
  a failing setup leaves no registry entry;
- `lane remove` refused with a claimed task;
- `start`: one test per refusal; success claims as `<machine>:<lane>` and resets the
  branch to the integration branch;
- `maxActiveLanes`: second lane refused at limit 1, allowed at 2;
- `land`: success pushes and marks the task landed with the range; failing gate pushes
  nothing and leaves the task claimed; rebase conflict refused and the rebase aborted;
  target moved between gate and push → rebased, gate re-run (count the gate runs),
  pushed; stale lock replaced, live lock refused; `--to` pushes to the other branch only;
- `up` switching projects runs the other project's `down` first, and is refused while
  that project has a task claimed from this machine;
- `land` of the last claimed task runs `down`.

# v2 — runner and resilience

v0 and v1 rules stand. v2 adds an unattended runner for `server` lanes and the rules that
let work survive a power cut, a usage limit, a changed plan and a machine short of memory.
Principle: **every step is recorded before it starts, and every step can be repeated.**
The store says what is claimed; a local journal says how far the lane got; the lane's
working tree and branch hold the work. A tick reads all three and continues.

## Configuration added

Project file:

```json
{
  "run": {
    "models": { "default": "sonnet", "opus": "opus", "assay-engineer": "opus" },
    "maxTurns": 250,
    "implementPrompt": ".lanekit/implement.md",
    "reviewPrompt": ".lanekit/review.md",
    "reviewModel": "opus",
    "reviewRounds": 2,
    "attempts": 3
  }
}
```

`models` maps the first word of a task's stamp (`[assay-engineer @ high]` → `assay-engineer`)
to a model name; no match or no stamp → `default`; `default` absent and no match → the
task is not eligible for the runner. Prompt files are read from the lane; in them
`{id}`, `{item}` (the item file text), `{lane}`, `{target}` (the land branch), `{outcome}` (absolute path of
the outcome file) and `{findings}` are replaced.

Machine file:

```json
{
  "runner": {
    "claude": "claude",
    "wrap": "systemd-run --user --scope -q -p MemoryMax=3500M -p CPUWeight=50 --",
    "minFreeMemMb": 1500,
    "minFreeDiskGb": 5,
    "idleSleepSec": 300,
    "limitSleepSec": 1800
  }
}
```

All optional. `claude` is the executable (tests point it at a fake). `wrap` is prepended
to every agent and gate command line.

## Files

- Journal `$LANEKIT_HOME/runs/<project>/<lane>.json`, replaced atomically (write a temp
  file, rename): `{ id, phase, sessionId, attempts, round, bodyHash, base, startedAt, lastError }`.
  `phase` is `implement`, `review`, `gate`, `publish`.
- Outcome `$LANEKIT_HOME/runs/<project>/<lane>.outcome.json`, written by the agent:
  implement `{ "status": "done" | "blocked", "summary": "...", "question": "..." }`;
  review `{ "verdict": "pass" | "fix" | "block", "findings": ["..."] }`. The runner
  deletes it before every agent start.
- Log `$LANEKIT_HOME/runs/<project>/<lane>.log`, appended.
- Store `control/<machine>.json`: `{ "pausedUntil": "<ISO>" | null, "reason": "..." }`.
  Not an item; `check` ignores `control/`.

## Commands added

| Command | Does |
| --- | --- |
| `lk run [--once] [--lane <name>]` | The runner for one `server` lane of this machine (default: the current lane). `--once` does one tick and exits; without it, repeats ticks forever, sleeping `idleSleepSec` after a tick that did nothing and `limitSleepSec`-bounded sleeps while paused |
| `lk pause [--machine <m>] [--until <ISO>] [--reason <text>]` / `lk resume [--machine <m>]` | Writes `control/<machine>.json` (default: this machine; no `--until` = until resumed). Any machine may pause any other |
| `lk accept <id>` | Inside a dev lane with a clean tree and no claimed task: fetch, `git checkout -B lane/<name> origin/review/<id>`, then land exactly as `lk land` does (rebase, gate, push, mark `<id>` landed from state `review`), then delete `origin/review/<id>`. Rebase conflict or gate failure: nothing is pushed, the item stays `review` |
| `lk reject <id> --note <text>` | Item `review` → `open`, note appended to the body, `origin/review/<id>` deleted |

Bare `lk` also prints `paused until …` for this machine, per lane the journal phase (`run <lane>: <phase> <id>`), and the land-branch distance above.

## One tick

A tick holds the lock `$LANEKIT_HOME/locks/run-<project>-<lane>.lock` (same stale-pid rule
as the landing lock; held by a live pid: exit 0, nothing done). Steps, in order:

1. **Sync** the store. No network: sleep and retry; never work offline.
2. **Pause**: `control/<machine>.json` has a future `pausedUntil` (or `null` with a
   `reason`, meaning indefinitely) → tick does nothing.
3. **Resources**: free memory (MemAvailable) or free disk in the lane below the machine
   limits → tick does nothing and logs it. Never claims while short.
4. **Reconcile** the journal with the store:
   - journal names item X and the store has X `claimed` by this lane → continue X at the
     journal's phase;
   - the store has a task claimed by this lane but there is no journal (crash between
     claim and journal, or a `lk start` by hand) → new journal, phase `implement`;
   - journal names X but the store no longer has X claimed by this lane (released,
     dropped, re-planned) → **park**: commit everything in the lane as
     `wip(<X>): parked by the runner`, push `HEAD` to `refs/wip/<machine>/<lane>/<X>`
     (forced, best effort), reset the lane to `origin/<landBranch>`, delete the journal.
   - neither → **take**: the first task eligible for `server` whose stamp maps to a
     model; `lk start` it; write the journal. None: `lk down` if this machine holds no
     claims, tick does nothing.
5. **Body check**: if the item body's hash differs from `bodyHash`, record the new hash;
   the next agent prompt is prefixed with one line saying the item text changed.
6. Run the journal's phase, write the journal, continue with the next phase in the same
   tick until the item leaves the lane or the tick must stop.

Phases:

- **implement**: start the agent — `<wrap> <claude> -p <prompt> --model <m> --max-turns <n>
  --output-format json --permission-mode auto`, plus `--session-id <uuid>` on the first
  start of a round (uuid written to the journal first) and `--resume <sessionId>` on every
  later start of the same round. Cwd is the lane. Then, by result:
  - usage limit (see below) → pause, stop the tick, journal unchanged;
  - outcome `done` and the lane has commits over `base` → phase `review`;
  - outcome `blocked` → `lk block <id>` with the question, park the work as above (ref
    kept for whoever answers), delete the journal;
  - anything else (non-zero exit, no outcome, `done` with no commits) → `attempts + 1`,
    `lastError` recorded; below `run.attempts`: stop the tick (the next one resumes);
    at the limit: block the item with `lastError` as the question, park.
  After every agent exit, push `HEAD` to `refs/wip/<machine>/<lane>/<id>` (best effort)
  so a dead disk loses at most one agent run.
- **review**: fresh session (new uuid, `reviewModel`), prompt from `reviewPrompt`.
  `pass` → `gate`. `fix` → `round + 1`; within `reviewRounds`: phase `implement` with a
  new session and `{findings}` filled; over it: block with the findings. `block` → block.
  No `reviewPrompt` configured → straight to `gate`.
- **gate**: fetch, rebase onto `origin/<landBranch>` (conflict → abort, block the
  item naming the files, park), run the `gate` commands under `wrap`. Failure: counts as
  a `fix` review round with the failing command and the last 200 lines of its output as
  findings.
- **publish**: `git push --force origin HEAD:refs/heads/review/<id>`; set the item to
  `review` with a run record appended to its body (lane, model, session ids, turns and
  cost summed from the agent results, commit range, review verdict, gate result); delete
  the journal; reset the lane to `origin/<landBranch>`. The runner never pushes to
  `landBranch` or `integrationBranch`: `lk accept` on a dev machine pushes to `landBranch`.

**Usage limit**: the agent result is an error whose text matches
`/usage limit|rate limit|limit (will )?reset|overloaded|529|429/i`. Write
`control/<machine>.json` with `pausedUntil` = the reset time when the text carries one
(epoch seconds or ISO), else now + `limitSleepSec`; reason `limit`. A limit never counts
as an attempt.

**Signals**: on SIGTERM/SIGINT the runner forwards the signal to the child, waits for it,
leaves the journal as it is and exits 0. The next tick resumes the same session.

**Idempotence rules** a test must hold: killing the runner (SIGKILL) at any point and
running a tick again never claims a second item, never loses commits, never pushes to the
integration branch, and ends in the same final state as an uninterrupted run.

## Tests added

A fake `claude` (a node script chosen by `runner.claude`) driven by a scenario file:
per call it can commit a file, write an outcome, exit non-zero, print a limit error, or
hang until killed. Cover: the happy path to `review` with a run record; resume after a
kill in each phase (same session id resumed, no second claim); limit → paused → resumes
after `lk resume`; pause from another machine's actor; resources short → no claim;
re-planned item → parked ref exists and lane is clean; blocked outcome → `needs-input`;
attempts exhausted; review `fix` loop bounded; gate failure feeds findings; rebase
conflict; `accept` lands and deletes the review branch; `reject` reopens; two ticks at
once → one does nothing. Each seen failing once against a broken implementation.

## v2 amendments (choices where the text above was open or unsafe)

- `wrap` is split on whitespace into an argv prefix (no shell). Gate commands run as
  `<wrap> sh -c <command>`, with `{lane}` and `{base}` expanded first.
- The journal also holds `sessionStarted`, `bodyChanged`, `findings`, `turns`, `cost`,
  `sessions`, `models`, `verdict`, `gate`. After a fix round (review `fix` or gate
  failure) `attempts` is reset and a new session starts. After a successful gate rebase
  `base` is the new `origin/<landBranch>`. The publish commit range is `merge-base..HEAD`,
  computed at publish time.
- Park resets the lane only after the wip push succeeded. If that push fails, the lane and
  journal are kept and the tick fails (no commit is ever lost).
- `done` with uncommitted changes or no commits is a failed attempt. The failure text is
  prefixed to the next prompt for that item.
- No `reviewPrompt`: review is skipped (verdict `skipped`). There is no default review
  prompt. The default implement prompt names `Outcome file: {outcome}`.
- A `--resume` that fails with "No conversation found" rotates to a new session.
- Crash safety order in publish: push `review/<id>`, set the item `review`, reset the lane,
  delete the journal. A journal at phase `publish` whose item is already `review` is
  finished by the next tick (lane reset, journal deleted) without a second run record.
- `lk reject` keeps the work: it copies `origin/review/<id>` to `refs/wip/rejected/<id>`
  before deleting `review/<id>`, and clears `claimed_by`/`claimed_at`.
- `lk accept` requires the item to be in state `review`, refuses a lane branch with
  unintegrated commits, and on landing failure resets the lane to `origin/<landBranch>`.
- `lk pause` without `--until` writes `{ "pausedUntil": null, "reason": <reason or "paused"> }`;
  `lk resume` writes `{ "pausedUntil": null, "reason": "" }` (not paused).
- A tick that stops on a usage limit reports `stopped (limit)`; later ticks report `paused`.
- SIGKILL of the runner leaves the agent child running; run the runner under systemd, whose
  cgroup kill ends the whole tree. SIGTERM/SIGINT are forwarded and wait for the child.
- `lk run` needs a `run` block, `landBranch` (or `integrationBranch`) and a `server` lane.
