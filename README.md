# lanekit

lanekit coordinates work on a project across lanes (persistent clones) and machines. It keeps a planning store in its own git repository: tasks, questions and plans as small Markdown files. Every command syncs the store first, and every write is one commit pushed at once. This version covers the store and the item commands only.

## Install

Node 22 or newer. There are no dependencies.

```
npm link
```

Or link the entry file yourself:

```
ln -s "$PWD/bin/lk.mjs" ~/bin/lk
```

## Configuration

**`lanekit.json`** sits in the project repo. lanekit finds it by walking up from the working directory. `--project <dir>` starts the walk in another directory.

```json
{
  "project": "demo",
  "idPrefix": "DEMO",
  "store": { "remote": "git@example.com:me/demo-planning.git", "branch": "main" },
  "gaps": { "dir": "docs/gaps", "prefix": "GAP" }
}
```

`project`, `idPrefix` and `store.remote` are required. `store.branch` defaults to `main`. `gaps` is optional. `integrationBranch`, `gate`, `services` and `stamps` are accepted and ignored. Any other top-level key is an error.

**`~/.config/lanekit/machine.json`** is optional. Set `LANEKIT_MACHINE` to use another path. Today lanekit reads only `actor`, the default for `--as`. It falls back to the host name.

```json
{ "machine": "laptop", "actor": "laptop" }
```

The store is checked out in `$LANEKIT_HOME/stores/<project>`. `LANEKIT_HOME` defaults to `~/.local/share/lanekit`.

Gaps live in the project repo. `<gaps.dir>/<id>.md` is an open gap. `<gaps.dir>/closed/<id>.md` is a closed one. lanekit only reads their ids.

## Store layout

```
items/DEMO-0001.md   tasks and questions
plans/<key>.md       plans
counters.json        last number allocated per prefix
archive/             ignored by lanekit
```

## Item format

A file has a frontmatter block between `---` lines, then a free body. The frontmatter is not YAML. Each line is `key: value`. A value is a bare scalar, a double-quoted string, or an inline list such as `[a, "b, c", d]`.

```
---
id: DEMO-0003
kind: task
title: Add the parser
state: open
plan: demo-plan
phase: build
depends_on: [DEMO-0001, GAP-0004]
lane: dev
paths: [src/parser/]
priority: 20
created: 2026-01-15
---

Free text.
```

Keys: `id`, `kind` (`task`, `question`, `plan`), `title`, `state`, `plan`, `phase`, `phases` (plans), `depends_on`, `waits_on`, `lane` (`dev`, `server`, `any`), `stamp`, `paths`, `closes`, `exit`, `priority` (lower runs first, default 50), `claimed_by`, `claimed_at`, `created`. Unknown keys are errors in `lk check`.

States: task `open claimed needs-input review landed dropped`; question `open answered dropped`; plan `proposed active waiting done dropped`.

An id is resolved when its task is `landed`, its question `answered`, its plan `done`, or its gap closed. `dropped` is not resolved.

## Commands

All commands accept `--json` and `--project <dir>`. Read commands also accept `--offline`, which skips the sync. Exit codes: 0 ok, 1 usage or validation error, 2 operation refused.

| Command | Does |
| --- | --- |
| `lk store init` | Create the layout in an empty remote. Refuses if `items/` exists. |
| `lk sync` | Run sync only. |
| `lk status [--plan <key>]` | Per plan and phase: counts by state and every open item. |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks (default 5). |
| `lk inbox [--who <name>]` | Open questions and `needs-input` tasks, most-blocking first. |
| `lk graph [--plan <key>]` | Mermaid flowchart of items and dependencies. |
| `lk show <id>` | Print the file. |
| `lk new <task\|question\|plan> --title ...` | Create an item. Flags: `--id` (plans), `--plan`, `--phase`, `--phases`, `--depends a,b`, `--waits-on`, `--lane`, `--stamp`, `--paths a,b`, `--closes a,b`, `--exit`, `--priority`, `--body`. |
| `lk new --batch <file.json>` | Create many items in one commit. `depends_on` and `plan` may name another entry's `ref`. |
| `lk id <PREFIX> [-n N]` | Allocate N ids for a prefix (used for gap ids). |
| `lk claim <id> [--as <actor>]` | Claim an eligible task. |
| `lk release <id>` | Give a claimed task back. |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]` | Move to `review`, or to `landed` with `--landed`. Appends a run record. |
| `lk block <id> --question <text> [--who <name>]` | Move a claimed task to `needs-input`. |
| `lk ask --title ... --who <name> [--blocks a,b] [--body ...]` | Create a question and make the listed items depend on it. |
| `lk answer <id> <text>` | Answer a question, or a `needs-input` task. |
| `lk set <id> <key>=<value>...` | Edit frontmatter keys. An empty value removes the key. |
| `lk check` | Validate everything. Exit 1 if any defect. |

## Sync and claim rules

Every command starts with sync, except `store init`:

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. Fetch and rebase on the remote. On a conflict, abort the rebase and fail, naming the files.
3. Push if ahead.

Every write is one commit, pushed at once. If the push is rejected, lanekit resets to the remote branch, reads the store again, checks the operation again and retries, at most 3 times. An operation that is no longer valid fails with exit code 2. Ids come from `counters.json`, which is bumped in the same commit as the new files, so ids stay unique across machines.

A task is eligible for a lane when all of these hold:

- its state is `open`;
- every `depends_on` id is resolved;
- `waits_on` is empty;
- its `lane` is `any` or the requested lane;
- its `paths` do not overlap the `paths` of any `claimed` or `review` task.

Paths overlap when they are equal or one is a directory prefix of the other on a path segment boundary: `src/a/` overlaps `src/a/b.ts`, but `src/a` does not overlap `src/ab`.

Order: `priority`, then plan phase order inside one plan, then id number.

`lk claim` on a task that another actor claimed first fails with `lost race: <id> is claimed by <actor>` and exit code 2.

## Tests

```
npm test
```

Tests use temp directories and local bare repositories. They never read your real config or store.
