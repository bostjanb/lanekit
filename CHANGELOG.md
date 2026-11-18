# Changelog

All notable changes to lanekit are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). lanekit is pre-1.0: file formats
and command behaviour may change between minor versions.

## [Unreleased]

### Added

- Agent adapter interface (`src/agents/`, `docs/agents.md`): the runner drives its coding
  agent through an adapter. `claude-code` is the only adapter. Machine file keys
  `runner.agent` and `runner.bin`.
- The runner journal records the `agent`. A journal written by one agent is refused by
  another; journals without the field are read as `claude-code`.

### Deprecated

- Machine file key `runner.claude`. Use `runner.bin`. It still works; giving both with
  different values is an error.

### Changed

- Documentation rewritten for first-time readers: README, a topic-organised SPEC,
  CONTRIBUTING.
- Package metadata (`repository`, `keywords`, `author`, `files`).
- Neutral machine and actor names in the test fixtures.

## [0.3.0] - 2026-11-18

### Added

- Progress model: weighted progress per plan, phase and project; blocked and waiting
  groups; weights derived from the history of landed tasks of the same size class; an
  explicit `estimate` always wins.
- Velocity forecast from the last 14 days of landings, shown as a date range.
- Item keys `estimate`, `summary`, `internal`, plan `priority`, and the stamps `landed_at`
  and `answered_at`.
- Dashboard: bare `lk` shows who holds what, plan progress with bars and forecast, what
  needs you and what is next. `lk status` shows bars and percentages.
- `lk report`: team and client progress reports as Markdown or one self-contained HTML
  file.
- Stacked claims: `lk claim --stacked` and `lk start --stacked` take a task whose open
  dependencies are all in review. `lk check` warns about stale claims and reviews, about
  `waits_on` left on resolved tasks and about broken stacks.
- `lk portfolio`: every project registered on a machine, by priority, with progress, waiting
  items and the next task. Project `priority` and `group` in `machine.json`.
- `lk init`: writes `lanekit.json`, initialises a local or remote store and registers the
  project.
- The runner yields to a project with a smaller priority number when the machine is at its
  lane limit.
- The dashboard shows the plan title under its bar.
- MIT licence and a test workflow.

## [0.2.0] - 2026-11-17

### Added

- Lanes: `lk lane add`, `create`, `list` and `remove`; the current lane and its actor,
  `<machine>:<lane>`.
- Services: `lk up` and `lk down`, with one active project per machine.
- `lk start`: claim a task, run `lk up` and cut `lane/<name>` from the land branch. The claim
  comes last.
- `lk land`: rebase, run the gate, push without force, mark the task landed; machine-wide
  lock; up to 3 rounds when the target moves.
- `landBranch` next to `integrationBranch`: all landing goes through `landBranch`; a human
  merges it into `integrationBranch`.
- Command help generated from each command's `meta`.
- The unattended runner: `lk run`, `lk pause`, `lk resume`, `lk accept` and `lk reject`.
  A journal, wip refs and a pause file let work survive a power cut, a usage limit, a
  re-planned task and a machine short of memory or disk. The runner publishes to
  `review/<id>` and never pushes to the land branch.
- Machine file keys `machine`, `user`, `maxActiveLanes`, `lanes` and `runner`; project file
  keys `lane`, `gate`, `services`, `landBranch` and `run`.

### Fixed

- `lk set` accepts list values as `a,b` or `[a, b]`.

## [0.1.0] - 2026-11-17

### Added

- The planning store: items, questions and plans as Markdown files with a restricted
  frontmatter, in their own git repository.
- Sync before every command and one pushed commit per write, with reset and retry when a
  push is rejected; ids that stay unique across machines.
- Commands `store init`, `sync`, `status`, `next`, `inbox`, `graph`, `show`, `new` (also
  `--batch`), `id`, `claim`, `release`, `done`, `block`, `ask`, `answer`, `set` and `check`.
- Eligibility: state, dependencies, `waits_on`, lane kind and path overlap.

### Fixed

- A failed push leaves no local-only write behind.
- Batch entries may set a state; gap ids come from file names.
