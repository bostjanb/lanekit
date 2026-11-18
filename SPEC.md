# lanekit specification

This file specifies the behaviour of lanekit 0.3. It is organised by topic. The README
explains the ideas and shows how to use them; this file states the rules. The history of
how the rules arrived is in `CHANGELOG.md`.

lanekit coordinates work on a project across lanes (persistent clones) and machines. It
keeps a planning store in its own git repository and manages lanes, project services,
landing and an unattended runner.

Hard rules for the code:

- Node >= 22, ES modules, no dependencies, no build step. Tests use `node:test`.
- The kit holds no project data. Nothing in code, tests or docs names a real project,
  client or company; examples use `demo` / `DEMO`.
- Smallest correct thing: no plugin system, no abstraction without two users.
- No comments unless the why is non-obvious.

Source layout:

```
bin/lk.mjs            entry; parses argv, dispatches, sets the exit code
src/commands/*.mjs    one file per command; each exports `meta` and `run`
src/config.mjs        project and machine configuration
src/frontmatter.mjs   parse and serialise the restricted frontmatter
src/git.mjs           thin wrappers over `git` (execFile, never a shell string)
src/store.mjs         store checkout, sync, commit-and-push with retry
src/items.mjs         load, validate, graph helpers
src/eligibility.mjs   which items a lane may take
src/progress.mjs      weights, progress, forecast, bars
src/report.mjs        team and client reports
src/portfolio.mjs     cross-project reading and the runner's yield decision
src/runner.mjs        the unattended runner
test/*.test.mjs
```

## 1. Store and files

### 1.1 Store

The store is a git repository of Markdown and JSON files. Layout:

```
items/DEMO-0001.md     tasks and questions
plans/<key>.md         plans (key is a lowercase slug)
counters.json          {"DEMO": 12, "GAP": 40}: last allocated number per prefix
control/<machine>.json runner pause state (see 8.7)
archive/               anything; ignored by lanekit
```

`check` ignores `control/` and `archive/`.

The checkout of a store is `$LANEKIT_HOME/stores/<project>`. `LANEKIT_HOME` defaults to
`~/.local/share/lanekit`. lanekit clones the store on first use. `lk store init` creates
the layout and `counters.json` in an empty remote and refuses if `items/` exists.

### 1.2 Gaps

When `gaps` is configured, gaps live in the project repo, not the store.
`<gaps.dir>/<id>.md` is an open gap and `<gaps.dir>/closed/<id>.md` a closed one, for files
named `<gaps.prefix>-*.md`. lanekit only reads the file names. `lk id <PREFIX>` allocates
gap ids from `counters.json`.

### 1.3 Project file `lanekit.json`

Found by walking up from the working directory. `--project <dir>` starts the walk in
another directory. A missing file is a usage error. A top-level key other than those below
is an error naming the key.

| Key | Rule |
| --- | --- |
| `project` | required, non-empty string |
| `idPrefix` | required; uppercase letters and digits, starting with a letter |
| `store.remote` | required; a git URL or a path |
| `store.branch` | optional; default `main` |
| `gaps` | optional; `{ "dir", "prefix" }`, both required when present |
| `integrationBranch` | optional string |
| `landBranch` | optional string; default `integrationBranch` |
| `lane.setup` | optional list of commands run by `lk lane create` |
| `lane.copy` | optional list of files copied by `lk lane create` |
| `gate` | optional list of commands run before a push |
| `services.up`, `services.down` | optional lists of commands |
| `run` | optional runner settings (see 8.1) |
| `stamps` | accepted and ignored |

A missing optional key is an error only when a command needs it; the error names the key.
Every list holds non-empty strings.

`landBranch` is the branch all landing goes through. Wherever this specification says a lane
starts from, rebases onto or pushes to "the land branch", it means `landBranch`. A human
merges `landBranch` into `integrationBranch` by merge request. When `landBranch` differs
from `integrationBranch`, nothing in lanekit pushes to `integrationBranch`: `lk land --to
<integrationBranch>` is refused with exit 2.

Command strings (`lane.setup`, `gate`, `services.*`) run through `sh -c` with the lane
directory as the working directory and inherit stdio. `{lane}` is replaced by the lane name
and `{base}` by `origin/<landBranch>` (for `lk land --to X`, by `origin/X`).

### 1.4 Machine file

`~/.config/lanekit/machine.json`; the environment variable `LANEKIT_MACHINE` overrides the
path. The file is optional. It must be a JSON object. lanekit rewrites it when lanes or
projects are added or removed, keeping unknown keys and 2-space JSON.

| Key | Rule |
| --- | --- |
| `machine` | machine name; default the host name |
| `actor` | default for `--as` outside a lane; default the host name |
| `user` | the `--who` used by bare `lk`; default `user` |
| `maxActiveLanes` | positive integer; the most tasks `<machine>:*` may hold claimed. Absent: no limit |
| `projects` | list of `{ name, path, priority?, group? }`; see 10.1 |
| `runner` | runner settings (see 8.1) |
| `lanes` | list of `{ project, name, path, kind }` |

`kind` is `dev` or `server` (default `dev`). A lane name matches `^[a-z0-9]+$`. Paths may
start with `~/`.

### 1.5 Local state

All under `$LANEKIT_HOME`:

- `state.json`: `{ "activeProject": "demo" | null }`, which project has its services up.
- `locks/land.lock`, `locks/run-<project>-<lane>.lock`: lock files holding a pid (see 4.4).
- `runs/<project>/<lane>.json`: runner journal. It names the `agent` that wrote it (absent: `claude-code`); a journal of another agent than the selected one is refused. `.outcome.json`: outcome file. `.log`:
  appended log (see 8.2).

Tests set `LANEKIT_HOME` and `LANEKIT_MACHINE` to temporary paths and use local bare
repositories as remotes.

## 2. Item model and states

### 2.1 Item files

An item file is Markdown with a frontmatter block between `---` lines, then a free body.

The frontmatter is not YAML. It is one `key: value` per line. A value is a bare scalar, a
double-quoted string (`\"` and `\\` escapes), or an inline list `[a, "b, c", d]`. There is no
nesting and there are no multi-line values. The serialiser quotes a string only when needed
(leading or trailing space, starts with `[` or `"`, contains `: ` or ` #`, is empty, or,
inside a list, contains `,` or `]`). Parse then serialise preserves key order and the body
byte for byte. A malformed line is an error with file and line number.

### 2.2 Keys

| Key | Kinds | Rule |
| --- | --- | --- |
| `id` | all | required; equals the file name without `.md`. Tasks and questions: `<idPrefix>-<4+ digits>`. Plans: the slug |
| `kind` | all | `task`, `question` or `plan` |
| `title` | all | required, non-empty |
| `state` | all | see 2.3 |
| `plan` | task, question | optional; must name an existing plan |
| `phase` | task, question | optional string; if the plan lists `phases`, must be one of them |
| `phases` | plan | optional list of phase keys, in order |
| `depends_on` | all | list of ids: store items, plans or gap ids |
| `waits_on` | all | optional free string naming who must act (`user`, `client`, ...) |
| `lane` | task | `dev`, `server` or `any`; default `any` |
| `stamp` | task | optional string; the size class for derived weights (see 9.1) and the model key for the runner (see 8.1) |
| `paths` | task | list of repo paths the task owns; a directory ends in `/` |
| `closes` | task | list of gap ids, recorded only |
| `exit` | task, plan | optional string |
| `priority` | task, plan | integer. Tasks: default 50, lower runs first. Plans: lower is more important; plans without it sort after those with it, then by key |
| `estimate` | task | optional positive number; always wins over the derived weight |
| `summary` | all | optional one plain sentence for reports, no ids |
| `internal` | all | `true` or `false`, default false. A task of an internal plan is internal |
| `claimed_by`, `claimed_at` | task | set by `claim`; removed by `release` and when the task leaves `claimed` for `open` |
| `stacked_on` | task | list of ids; set by a stacked claim; cleared by `release`, `reject` and `answer` of a `needs-input` task |
| `landed_at` | task | ISO date-time; stamped when the state changes to `landed` |
| `answered_at` | question | ISO date-time; stamped when the state changes to `answered` |
| `created` | all | ISO date, set by `new` |

`landed_at` and `answered_at` are stamped whenever the state changes to those values (so
`done --landed`, `land`, `accept`, `answer` and `set state=...` all stamp) unless the change
names the key itself. They are never cleared.

An unknown key, or a key that does not belong to the item's kind, is a `check` error.

### 2.3 States

- task: `open`, `claimed`, `needs-input`, `review`, `landed`, `dropped`
- question: `open`, `answered`, `dropped`
- plan: `proposed`, `active`, `waiting`, `done`, `dropped`

**Resolved** means: task `landed`; question `answered`; plan `done`; gap closed. `dropped`
is not resolved. An unknown id is not resolved.

### 2.4 Run records

A run record is appended under a `## Runs` heading (created once) as one list line:
`- <ISO time> <actor> <new state> commits=<range> result=<text> — <note>`, omitting absent
parts.

### 2.5 `lk check`

`check` validates the whole store, lists every defect and exits 1 if there is any. It
reports: malformed frontmatter; unknown or missing keys; an id not matching the file name;
duplicate ids; a state invalid for the kind; unknown `plan` or `phase`; a dependency on an
unknown id; a dependency cycle (it prints the cycle); a non-resolved item depending on a
`dropped` one; two `claimed`/`review` tasks with overlapping paths (a stacked item's own
base excepted); a counter lower than the highest allocated number of its prefix; a `claimed`
task without `claimed_by`; an `estimate` that is not a positive number; an `internal` that
is not `true` or `false`; a bad timestamp.

It also prints warnings, which do not change the exit code: claims older than 24 hours and
reviews older than 48 hours (both by `claimed_at`); tasks whose dependencies are all
resolved but that still carry `waits_on`; stacked items whose base was rejected, released,
dropped or is missing. The JSON output holds the warnings under `warnings`.

## 3. Eligibility and stacking

A task is eligible for lane kind L when all of these hold:

- `state` is `open`;
- every `depends_on` id is resolved;
- `waits_on` is empty;
- `lane` is `any` or L (no L given: any lane);
- its `paths` do not overlap the `paths` of any task in state `claimed` or `review`.

Two paths overlap when they are equal or one is a directory prefix of the other on a path
segment boundary: `src/a/` overlaps `src/a/b.ts`; `src/a` does not overlap `src/ab`. A path
without a trailing `/` is still treated as a possible directory prefix on a segment
boundary. A task with no `paths` overlaps nothing.

Order: `priority` ascending, then the plan's `phases` order where both tasks share a plan,
then id number ascending.

**Stacked claims.** With `--stacked`, a task may be claimed when every unresolved dependency
is a task in `review`. The claim records `stacked_on: [ids]`. The paths rule skips a stacked
item's own base, in eligibility and in `check`. `lk start --stacked` needs an id, refuses
more than one base and cuts the lane from `origin/review/<base>`.

## 4. Sync and writes

### 4.1 Sync

Every command starts with sync, except `store init` and the commands that do not read a
store (`up`, `down`, `init`, `portfolio`, `lane add`, `lane create`, `run`). Read commands
accept `--offline`, which skips the sync but needs an existing checkout; write commands
refuse `--offline`.

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. `git pull --rebase`. On a conflict, abort the rebase and fail, naming the files.
3. Push if ahead.

### 4.2 Writes

Every write is one commit, pushed at once. Commit messages are `<verb>(<id>): <title or
note>`, for example `claim(DEMO-0007): laptop:a`. If the push is rejected, lanekit resets
hard to the remote branch, re-reads, re-validates the operation against the new state and
retries, at most 3 times. A failed push leaves no local-only write behind. An operation that
is no longer valid after the re-read fails with a clear message and exit code 2; for `claim`
the message is `lost race: <id> is claimed by <actor>`.

Id allocation (`new`, `id`) bumps `counters.json` in the same commit as the files it
creates, so the same retry rule makes ids unique across machines.

### 4.3 Exit codes and output

All commands accept `--json` for machine output and `--project <dir>`. Exit codes: 0 ok, 1
usage or validation error, 2 operation refused (lost race, not eligible, wrong state).

Every command module exports `meta.usage` and `meta.summary`. `lk help`, `lk --help` and
`lk <command> --help` are generated from them.

### 4.4 Locks

A lock file contains a pid. A lock whose pid is not alive is stale and is replaced. A lock
is always released on exit, including on failure.

## 5. Commands

| Command | Does |
| --- | --- |
| `lk store init` | Creates the layout and `counters.json` in an empty remote; refuses if `items/` exists |
| `lk sync` | Runs sync only |
| `lk status [--plan <key>]` | Per plan: state, bar and percent; per phase the counts by state, bar and percent, and each non-resolved item (`id state title`, plus `waits_on` and unresolved dependencies). Items with no plan last. JSON gains `progress` |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks (default 5) with stamp and paths |
| `lk inbox [--who <name>]` | Open questions and `needs-input` tasks, filtered by `waits_on` when `--who` is given, each with the count of items that transitively depend on it, most-blocking first |
| `lk graph [--plan <key>]` | Mermaid `flowchart LR` of items and dependency edges, one class per state, to stdout |
| `lk show <id>` | Prints the file |
| `lk new <task\|question\|plan> --title ...` | Creates the item, prints its id. Flags: `--id <slug>` (plans), `--plan`, `--phase`, `--phases`, `--depends a,b`, `--waits-on`, `--lane`, `--stamp`, `--paths a,b`, `--closes a,b`, `--exit`, `--priority`, `--estimate`, `--summary`, `--internal`, `--body` |
| `lk new --batch <file.json>` | Creates many items in one commit. Entries are objects with the same keys plus an optional `ref` and an optional `state` (for imports); `depends_on` and `plan` may name another entry's `ref`, replaced by its allocated id. Prints a ref to id map. Gap ids come from file names |
| `lk id <PREFIX> [-n N]` | Allocates N ids (default 1) for a prefix and prints them |
| `lk claim <id> [--as <actor>] [--stacked]` | Requires eligibility; sets `claimed`, `claimed_by`, `claimed_at` |
| `lk release <id>` | `claimed` to `open`, clears the claim |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]` | `claimed` to `review`, or `claimed`/`review` to `landed` with `--landed`; appends a run record |
| `lk block <id> --question <text> [--who <name>]` | `claimed` to `needs-input`, sets `waits_on` (default `user`), appends the question to the body |
| `lk ask --title ... --who <name> [--blocks a,b] [--body ...]` | Creates a question with `waits_on`, and adds it to `depends_on` of each `--blocks` item, in one commit |
| `lk answer <id> <text>` | Question to `answered` with the answer appended and `waits_on` cleared; or a `needs-input` task to `open` with the answer appended and `waits_on` cleared |
| `lk set <id> <key>=<value>...` | Edits frontmatter keys, validated like `check`. An empty value removes the key. List keys take `a,b` or `[a, b]`. `id` and `kind` cannot be changed |
| `lk check` | See 2.5 |
| `lk` | The dashboard (see 9.4) |
| `lk report ...` | See 9.5 |
| `lk portfolio [--group <g>]` | See 10.2 |
| `lk init ...` | See 10.3 |
| `lk lane add\|create\|list\|remove` | See 6.1 |
| `lk up`, `lk down` | See 6.3 |
| `lk start [<id>] [--stacked]` | See 6.4 |
| `lk land [--no-item] [--to <branch>]` | See 7 |
| `lk run`, `lk pause`, `lk resume`, `lk accept`, `lk reject` | See 8 |
| `lk help`, `lk <command> --help` | Print usage |

## 6. Lanes and services

### 6.1 Lane commands

| Command | Does |
| --- | --- |
| `lk lane add <name> [--path <dir>] [--kind dev\|server]` | Registers an existing checkout (default: the project directory) as a lane. Refuses a duplicate name or path |
| `lk lane create <name> [--kind ...] [--path <dir>]` | Clones the project's `origin` URL to `<project dir>-lane-<name>` (or `--path`), copies each `lane.copy` file from the project directory if it exists there, runs `lane.setup` in the clone, registers the lane. A failed setup leaves the clone unregistered and says so |
| `lk lane list` | Lanes of this project: name, kind, path, branch, claimed item |
| `lk lane remove <name>` | Unregisters. Refuses while the lane has a claimed task. Never deletes the directory |

### 6.2 Current lane and actor

The current lane is the registered lane of this project whose path equals or contains the
working directory (realpath on both sides). A sibling directory whose name merely shares a
prefix is not inside the lane. The actor of a lane is `<machine>:<lane>`, and it replaces
the default `--as` whenever a command runs inside a lane.

### 6.3 Services

`lk up` runs `services.up` and records `activeProject`. `lk down` runs `services.down` and
clears it. `up` while another project is active runs that project's `down` first (its path
comes from the machine file's `projects`), unless a task in that project's store is claimed
by an actor of this machine; then it refuses with exit 2 naming the task. `up` when already
active for this project still runs the commands, so they must be idempotent.

### 6.4 `lk start`

Inside a lane only. It refuses (exit 2) when:

- the lane already has a claimed task;
- the number of tasks claimed by `<machine>:*` in this store is already `maxActiveLanes`;
- the working tree is dirty;
- the local branch `lane/<name>` has commits not in `origin/<landBranch>`.

Otherwise: fetch; pick `<id>` or the first task eligible for the lane's kind (none: exit 2
`no eligible tasks`, nothing changed); run `lk up` if `services.up` is configured; `git
checkout -B lane/<name> origin/<landBranch>`; and only then claim the task. It prints the
item file. The claim comes last so that a failing `up` or checkout never leaves a task
claimed.

## 7. Landing

`lk land` runs inside a lane. The target branch T is `--to` or `landBranch`.

1. The lane must have exactly one claimed task, unless `--no-item`. A dirty working tree is
   refused.
2. Take the machine-wide lock `$LANEKIT_HOME/locks/land.lock`. Held by a live pid: exit 2
   `another landing is running (pid N)`.
3. Fetch. If `origin/T` exists, rebase onto it; on a conflict abort the rebase and exit 2
   naming the files. If HEAD equals `origin/T`: exit 2 `nothing to land`.
4. Run each `gate` command in order. The first non-zero exit gives exit 2 naming the
   command; nothing is pushed.
5. `git push origin HEAD:refs/heads/T`, never forced. Rejected because T moved: back to
   step 3, at most 3 rounds in all (the gate runs again each round). Any other push
   failure: exit 1 with git's message.
6. With an item: mark it landed exactly as `lk done <id> --landed --commits
   <old origin/T>..<HEAD>` does (a new branch: just `<HEAD>`).
7. If no task in this store is claimed by `<machine>:*` any more, run `lk down`.

It prints the landed range and the target branch.

`lk accept <id>` lands runner work the same way (see 8.6).

## 8. Runner and recovery

The unattended runner works one `server` lane. Principle: every step is recorded before it
starts, and every step can be repeated. The store says what is claimed; a local journal says
how far the lane got; the lane's working tree and branch hold the work. A tick reads all
three and continues.

The runner drives the agent through an adapter (`src/agents/`, contract in `docs/agents.md`).
An adapter is an object with `name`, `defaultBin`, `newSession()`, `command({ bin, session,
resume, prompt, model, maxTurns })` returning `{ argv }`, and `classify({ code, stdout,
stderr })` returning `{ ok, limit, lostSession, retryAt, errorText, summary, turns, cost }`.
The runner owns the phases, the journal and the pause; the adapter owns every flag of the
agent CLI and the reading of its output. Only `claude-code` exists. Sections 8.4 and 8.8
describe it.

### 8.1 Configuration

Project file `run` block (all keys optional; unknown keys are errors):

| Key | Default | Rule |
| --- | --- | --- |
| `models` | `{}` | maps the first word of a task's `stamp` (`[deep @ high]` gives `deep`) to a model name. No match or no stamp: `default`. `default` absent and no match: the task is not eligible for the runner |
| `maxTurns` | 250 | integer >= 1 |
| `implementPrompt` | built in | path of a prompt file, read from the lane. The built-in prompt names `Outcome file: {outcome}` |
| `reviewPrompt` | none | path of a prompt file. Without it the review step is skipped (verdict `skipped`); there is no default review prompt |
| `reviewModel` | none | model of the review step |
| `reviewRounds` | 2 | integer >= 0 |
| `attempts` | 3 | integer >= 1 |

In prompt files `{id}`, `{item}` (the item file text), `{lane}`, `{target}` (the land
branch), `{outcome}` (absolute path of the outcome file) and `{findings}` are replaced.

Machine file `runner` block (all keys optional; unknown keys are errors):

| Key | Default | Rule |
| --- | --- | --- |
| `agent` | `claude-code` | adapter name; an unknown name is a usage error listing the known names |
| `bin` | the adapter's `defaultBin` (`claude`) | the agent executable (tests point it at a fake) |
| `claude` | none | deprecated alias of `bin`; if both are given and differ, that is an error |
| `wrap` | empty | prepended to every agent and gate command line; split on whitespace into an argv prefix, no shell |
| `minFreeMemMb` | 1500 | number >= 0 |
| `minFreeDiskGb` | 5 | number >= 0 |
| `idleSleepSec` | 300 | number >= 0 |
| `limitSleepSec` | 1800 | number >= 0 |

`lk run` needs a `run` block, a land branch and a `server` lane. Gate commands run as `<wrap>
sh -c <command>`, with `{lane}` and `{base}` expanded first.

### 8.2 Files

- Journal `$LANEKIT_HOME/runs/<project>/<lane>.json`, replaced atomically (write a temp file,
  rename): `{ id, phase, agent, sessionId, sessionStarted, attempts, round, bodyHash, bodyChanged,
  base, startedAt, lastError, findings, turns, cost, sessions, models, verdict, gate }`.
  `phase` is `implement`, `review`, `gate` or `publish`.
- Outcome `$LANEKIT_HOME/runs/<project>/<lane>.outcome.json`, written by the agent.
  Implement: `{ "status": "done" | "blocked", "summary": "...", "question": "..." }`. Review:
  `{ "verdict": "pass" | "fix" | "block", "findings": ["..."] }`. The runner deletes it
  before every agent start.
- Log `$LANEKIT_HOME/runs/<project>/<lane>.log`, appended.

### 8.3 One tick

A tick holds the lock `$LANEKIT_HOME/locks/run-<project>-<lane>.lock`. Held by a live pid:
exit 0, nothing done. Steps, in order:

1. **Sync** the store. No network: sleep and retry; never work offline.
2. **Pause**: `control/<machine>.json` has a future `pausedUntil`, or `null` with a `reason`
   (meaning indefinitely): the tick does nothing.
3. **Resources**: free memory (MemAvailable) or free disk in the lane below the machine
   limits: the tick does nothing and logs it. It never claims while short.
4. **Reconcile** the journal with the store:
   - the journal names item X and the store has X `claimed` by this lane: continue X at the
     journal's phase;
   - the store has a task claimed by this lane but there is no journal (a crash between
     claim and journal, or a `lk start` by hand): new journal, phase `implement`;
   - the journal names X but the store no longer has X claimed by this lane (released,
     dropped, re-planned): **park** (see 8.5);
   - neither: **take** the first task eligible for `server` whose stamp maps to a model;
     `lk start` it; write the journal. None: `lk down` if this machine holds no claims; the
     tick does nothing.
5. **Body check**: if the item body's hash differs from `bodyHash`, record the new hash; the
   next agent prompt is prefixed with one line saying the item text changed.
6. Run the journal's phase, write the journal, continue with the next phase in the same tick
   until the item leaves the lane or the tick must stop.

A tick that stops on a usage limit reports `stopped (limit)`; later ticks report `paused`.
Without `--once`, `lk run` repeats ticks forever, sleeping `idleSleepSec` after a tick that
did nothing and `limitSleepSec`-bounded sleeps while paused.

### 8.4 Phases

- **implement**: start the agent, for `claude-code`: `<wrap> <bin> -p <prompt> --model <m> --max-turns <n>
  --output-format json --permission-mode auto`, plus `--session-id <uuid>` on the first
  start of a round (the uuid is written to the journal first) and `--resume <sessionId>` on
  every later start of the same round. The working directory is the lane. A `--resume` that
  fails with "No conversation found" rotates to a new session. The text of a failed attempt
  is prefixed to the next prompt for that item. By result:
  - usage limit (see 8.8): pause, stop the tick, journal unchanged;
  - outcome `done` and the lane has commits over `base`: phase `review`;
  - outcome `blocked`: `lk block <id>` with the question, park the work (the ref is kept for
    whoever answers), delete the journal;
  - anything else (non-zero exit, no outcome, `done` with no commits or with uncommitted
    changes): `attempts + 1`, `lastError` recorded. Below `run.attempts` the tick stops and
    the next one resumes. At the limit the item is blocked with `lastError` as the question
    and parked.

  After every agent exit, push `HEAD` to `refs/wip/<machine>/<lane>/<id>` (best effort), so
  a dead disk loses at most one agent run.
- **review**: a fresh session (new uuid, `reviewModel`), prompt from `reviewPrompt`. `pass`:
  phase `gate`. `fix`: `round + 1`; within `reviewRounds`, phase `implement` with a new
  session and `{findings}` filled; over it, block with the findings. `block`: block. No
  `reviewPrompt`: straight to `gate`.
- **gate**: fetch, rebase onto `origin/<landBranch>` (a conflict aborts the rebase, blocks
  the item naming the files and parks the work), run the `gate` commands under `wrap`. A
  failure counts as a `fix` review round, with the failing command and the last 200 lines
  of its output as findings. After a successful rebase `base` is the new
  `origin/<landBranch>`.
- **publish**: `git push --force origin HEAD:refs/heads/review/<id>`; set the item to
  `review` with a run record appended to its body (lane, model, session ids, turns and cost
  summed from the agent results, commit range, review verdict, gate result); reset the lane
  to `origin/<landBranch>`; delete the journal. The commit range is `merge-base..HEAD`,
  computed at publish time. The runner never pushes to `landBranch` or `integrationBranch`.
  Crash safety order: push `review/<id>`, set the item `review`, reset the lane, delete the
  journal. A journal at phase `publish` whose item is already `review` is finished by the
  next tick (lane reset, journal deleted) without a second run record.

After a fix round (review `fix` or a gate failure) `attempts` is reset and a new session
starts.

### 8.5 Parking

To park: commit everything in the lane as `wip(<X>): parked by the runner`, push `HEAD` to
`refs/wip/<machine>/<lane>/<X>` (forced, best effort), reset the lane to
`origin/<landBranch>`, delete the journal. The lane is reset only after the wip push
succeeded. If that push fails, the lane and journal are kept and the tick fails, so no
commit is ever lost.

### 8.6 Accept and reject

`lk accept <id>` runs inside a dev lane with a clean tree and no claimed task. The item must
be in state `review`. A lane branch with unintegrated commits is refused. It fetches, runs
`git checkout -B lane/<name> origin/review/<id>`, then lands exactly as `lk land` does
(rebase, gate, push, mark `<id>` landed from state `review`), then deletes
`origin/review/<id>`. On a rebase conflict or a gate failure nothing is pushed, the item
stays `review` and the lane is reset to `origin/<landBranch>`.

`lk reject <id> --note <text>` moves an item from `review` to `open`, appends the note to
the body, clears `claimed_by`, `claimed_at` and `stacked_on`, copies `origin/review/<id>` to
`refs/wip/rejected/<id>` and deletes `review/<id>`. The work is kept.

### 8.7 Pause and resume

The store holds `control/<machine>.json`: `{ "pausedUntil": "<ISO>" | null, "reason": "..." }`.
`lk pause [--machine <m>] [--until <ISO>] [--reason <text>]` writes it (default: this
machine). Without `--until` it writes `{ "pausedUntil": null, "reason": <reason or "paused"> }`.
Any machine may pause any other. `lk resume [--machine <m>]` writes `{ "pausedUntil": null,
"reason": "" }`, which is not paused. A pause takes effect at the next tick; it does not
interrupt a running agent.

### 8.8 Usage limit

A usage limit is an agent result that the adapter classifies as `limit`; for `claude-code`
it is an error whose text matches
`/usage limit|rate limit|limit (will )?reset|overloaded|529|429/i`. The runner writes
`control/<machine>.json` with `pausedUntil` set to the adapter's `retryAt` when it has one
(for `claude-code`, a future time in the text as epoch seconds or ISO), else now + `limitSleepSec`, and reason `limit`. A limit never counts
as an attempt.

### 8.9 Signals and idempotence

On SIGTERM or SIGINT the runner forwards the signal to the child, waits for it, leaves the
journal as it is and exits 0. The next tick resumes the same session. After SIGKILL of the
runner the agent child keeps running; run the runner under a supervisor that kills the whole
process tree when it stops, such as a systemd service.

Idempotence: killing the runner at any point and running a tick again never claims a second
item, never loses commits, never pushes to the integration branch, and ends in the same
final state as an uninterrupted run.

## 9. Progress and forecast, dashboard, reports

### 9.1 Weight

The weight of a task is `estimate` when it has one. Otherwise, if at least 3 landed tasks of
the same size class (`stamp`, or `none`) have both `claimed_at` and `landed_at`, it is the
median of their durations in hours (each capped at 48) divided by the median over all such
tasks. Otherwise it is 1. Weights are computed from the store on every call and never
written back.

### 9.2 Groups

A group (a plan, a phase, the project) has `done` (landed), `inFlight` (claimed, review,
needs-input), `todo` and `blocked` (open with an unresolved dependency or a `waits_on`),
each `{weight, count}`; `blockedOnAnswers`; `unestimated` (tasks with no explicit estimate);
`sources` (explicit, calibrated and default counts); `percent` (rounded down; 100 only when
nothing is left; 0 and `nothingPlanned` when empty); and `waiting`: open questions reached
through unresolved dependencies or the `plan` field, `needs-input` tasks and open tasks with
`waits_on`, grouped by `waits_on` (default `unassigned`). Dropped items and questions are
not in the totals. When more than half of the weights are default, the dashboard and the
reports say that estimates are rough.

### 9.3 Velocity and forecast

Speed is the landed weight with `landed_at` in the last 14 days divided by 14. A forecast
needs at least 3 such landings in that window and a speed above 0; otherwise the output is
"no forecast yet". The range is remaining / (speed x 1.3) to remaining / (speed x 0.7), as
dates. The weight blocked on answers is reported next to it.

`bar(done, inFlight, total, width)` draws `█` done, `▓` in flight and `░` for the rest. It is
exact at 0 and 100 percent and shows a full bar only when `done === total`.

### 9.4 Dashboard

Bare `lk` prints the dashboard. Colour is used only on a terminal with `NO_COLOR` unset. It
fits the terminal width and truncates titles with `…`. Sections:

- header: the project, and `<landBranch> is N commit(s) ahead of <integrationBranch>` (from
  the remote-tracking refs; omitted when they are the same branch or either ref is
  missing); inside a lane, the lane and its claimed item; `paused until ...` when this
  machine is paused; per registered lane with a journal, `run <lane>: <phase> <id>`;
- **Now**: all claimed and review tasks by `claimed_by`, with age since `claimed_at`,
  `stale?` past 24 hours, and `stacked on`;
- **Plans**: plans not done; active first, then by plan priority, then key. Each shows bar,
  percent, weights, in-flight count and forecast, the plan title when it differs from the
  key, and who is waited on. Plans with nothing eligible and everything waiting go under
  **Waiting**. An overall line follows;
- **Needs you**: the first 5 inbox lines for the machine `user`, with the total;
- **Next up**: the first 3 eligible tasks.

JSON output keeps the keys `project`, `paused`, `landAhead`, `runs`, `lane`, `plans`,
`inbox` and adds `working`, `overall`, `velocity`, `needsYou`, `nextUp` and `progress` per
plan. The `inbox` holds up to 10 items and the total.

### 9.5 Reports

`lk report [--audience team|client] [--format md|html] [--out <file>] [--since <date>]
[--plan <key>]` is a read command. It prints to stdout or to `--out`. `--since` (default 7
days ago) sets the "delivered" window by `landed_at`. Per plan: summary, percent, items
delivered since the date, in progress, next (3), forecast, waiting by who.

- `team` (default): item ids, actors, blockers, stale claims (24 hours) and stale reviews
  (48 hours) under "Needs attention".
- `client`: no ids, no lane, machine or actor names, no stamps, no paths. It uses `summary`
  and falls back to the title. Internal plans and internal items are left out of the lists,
  but internal items of a visible plan count in the totals. "Waiting on" lists only
  `waits_on` values other than `user`. The JSON of a client report holds no ids either.
- `html`: one self-contained file with CSS bars, light and dark colours
  (`prefers-color-scheme`), an A4 print layout and escaped text.

A footer states how the forecast is computed.

## 10. Portfolio and priority

### 10.1 Projects on a machine

`machine.json` `projects[]`: `{ name, path, priority?, group? }`. `priority` is an integer
(default 100, lower is more important), `group` a free label, names are unique, unknown keys
are kept.

**Isolation rule.** One store per project, each with its own remote. lanekit never copies
item text between stores. Cross-project views are computed locally and printed locally.

### 10.2 `lk portfolio`

`lk portfolio [--group <g>]` needs no project directory. For each registered project, in
priority order (then name), it loads the config from its path, syncs (unless `--offline`)
and reads that project's own store. It prints progress, the in-flight count, the items
waiting on the user and the next task. A store that cannot be read is listed with the
reason. It never writes a store.

### 10.3 `lk init`

`lk init --project <name> --prefix <PFX> --store <remote or path> [--integration <branch>]
[--priority <n>] [--group <label>]` refuses if `lanekit.json` exists. A store path that is
not a URL is created as a bare repository when missing. It writes `lanekit.json`, runs the
`store init` logic (a failure removes the file again) and registers the project in the
machine file.

### 10.4 Runner priority

With a cap (`maxActiveLanes`) and a registered project, `active` is the machine's claims
across all registered projects. When `active >= cap` the tick waits. When `active + 1 >=
cap`, the tick yields (status `yielded`, log "yielding to <project>") if a project with a
strictly smaller priority number has an eligible task the runner could take and a free
server lane; ties go to the name. Otherwise it starts. A project whose store cannot be read
is neither counted nor yielded to. The decision is a pure function (`decideStart`).
