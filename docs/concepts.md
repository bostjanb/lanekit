# Concepts

The words lanekit uses, each in a paragraph. [SPEC.md](../SPEC.md) has the exact rules.

## The picture

```mermaid
flowchart TB
  subgraph remote["Git host"]
    code[("project repository")]
    store[("store<br>tasks, questions, plans, settings")]
  end
  subgraph laptop["Machine: laptop"]
    la["lane a<br>a session works here"]
    lb["lane b"]
  end
  subgraph server["Machine: server"]
    ls["lane s"]
    worker["worker: lk run"]
    worker --> ls
  end
  la & lb & ls -->|"branches: lane, review"| code
  laptop & server -->|"every lk command syncs"| store
```

There is no server process and no database. Two git repositories hold everything: your project, and the store with the plan. Every machine has clones of both. A machine that is off misses nothing; it catches up at its next command.

## Store

A git repository that holds the plan as small files: `items/` (tasks and questions), `plans/`, `config/` (the project settings and one profile per machine) and `counters.json` (the last id handed out). It is a repository of its own or a branch `lanekit/store` of the project's remote. The local checkout lives under `~/.local/share/lanekit/stores/<project>`.

Every command that reads the store syncs it first, and every change is one commit, pushed at once. When two machines write at the same moment, one push is rejected; that machine reads the store again, checks that its change is still valid and retries. This is why two lanes can never claim the same task. You may edit store files by hand: the next command commits them as `edit: manual changes`, and `lk check` validates everything. A store checkout left without a commit by an interrupted first clone is repaired by the next sync.

## Workspace

The folder on a machine that holds one project: `lanekit.json` (which names the project, the store and the lanes that are not plain dev lanes; every checkout under `lanes/` is a lane), the main checkout `code/` and the lanes under `lanes/`. lk finds the workspace by walking up from the folder you are in, so read commands work anywhere inside it.

## Lane

A persistent clone of the project with a name (`a`, `b`), a kind and an actor name, `<machine>:<lane>`, for example `laptop:a`. A lane works one task at a time, on a branch `lane/<name>`. Because lanes are full clones and not worktrees, each has its own installed dependencies, build output and running services, and two lanes never disturb each other.

The kind is `dev` (a person or a session works there; the worker uses it only while it is free) or `server` (the worker's alone). A lane is *free* when it holds no claim, its tree is clean and it has no commit that no remote holds.

## Items: tasks and questions

An item is a Markdown file with a small frontmatter block and a free body. Ids look like `DEMO-0003` and are unique across machines.

A **task** is work to do. The keys that matter most:

| Key | What it says |
| --- | --- |
| `paths` | the files or folders the task owns. Two tasks whose paths overlap never run at the same time |
| `depends_on` | the items that must be resolved first |
| `exit` | when the task is done, as a check someone can run |
| `tier` | the weakest session that may take it (`fast`, `standard`, `deep` by default) |
| `priority` | lower runs first; 50 when absent |
| `needs` | what the machine must provide, such as `docker` |
| `estimate` | its weight in progress numbers; derived from history when absent |

A **question** is a decision that belongs to a person. It names who must answer (`waits_on`), may offer options with a recommendation, and blocks the tasks that depend on it until `lk answer`.

## Task states

```mermaid
stateDiagram-v2
  [*] --> open
  open --> claimed: lk start, lk claim
  claimed --> open: lk release, lk park
  claimed --> needs_input: lk block
  needs_input --> open: lk answer
  claimed --> review: lk done
  review --> open: lk reject
  claimed --> landed: lk land
  review --> landed: lk accept, lk bundle, lk reconcile
  landed --> [*]
  needs_input: needs-input
```

Any state can also move to `dropped` (`lk set <id> state=dropped`). A question is `open`, `answered` or `dropped`. An item is *resolved* when a task is landed, a question answered, a plan done or a gap closed; dropped is not resolved, so a task that depends on a dropped item waits until you remove the dependency.

## Eligible

A task may start when all of this holds: it is `open`; everything in `depends_on` is resolved; it waits on nobody; its plan is `proposed` or `active` (or it has no plan); what its plan is sequenced after is over; it fits the lane's kind; and its paths overlap no task that is claimed or in review. `lk next` lists the eligible tasks in order: priority, then the plan's phase order, then id.

## Plan

A plan groups tasks and questions, optionally in ordered phases. You write it as a plan document and apply it with `lk plan apply`; the document stays the source for the fields it holds. A plan is `draft`, `proposed`, `active`, `paused`, `done` or `dropped`. Nobody takes a task of a draft, paused, done or dropped plan, and the worker takes tasks of active plans only.

`lk plan after <key> add <ref>` sequences a plan after another plan, a phase or an item: its tasks wait until that is over. This is the owner's order between plans and does not change any task's dependencies.

**Waves** are how a plan fans out. Wave 1 holds the tasks with no open dependency, wave 2 those that depend only on wave 1, and so on. Tasks of one wave can run side by side, except those whose paths overlap, which are shown as a chain `a -> b`.

## Claim, gate and land

`lk start` **claims** a task for the lane: the store records who holds it and since when. The claim is a pushed commit, so every machine sees it.

A **gate** is a list of commands, such as `npm test`, that must pass before anything is pushed. A **precheck** is a cheaper list, such as the linter, that a session runs while it works.

To **land** is to get the work onto the work branch: `lk land` rebases, runs the gate, pushes without force and marks the task landed. A task can instead go to **review** with `lk done`; the work is then landed later, alone with `lk accept` or with others as a bundle. See [The daily loop](daily-loop.md).

## Branches

| Branch | What it is |
| --- | --- |
| base (`branches.base`) | the project's own branch, `main` for most |
| work (`branches.work`) | the branch lanekit lands on. By default the base branch. When it differs, lanekit never pushes to the base branch; a person merges work into base |
| `lane/<name>` | where a lane works, cut from the work branch at `lk start` |
| `review/<id>` | work published for review |

The specification calls the work branch `landBranch` and the base branch `integrationBranch`, their older names.

## Stacking

Task B depends on task A, and A is in review, not yet landed. `lk start B --stacked` lets B begin anyway: the lane is cut from A's review branch and B records `stacked_on: [A]`. `lk check` warns when A is later rejected.

The worker stacks by itself in one case, when the project sets `bundle.maxStack` (it is off until then): a lane that would idle takes a task held only because its paths overlap tasks in review that passed their review, and builds it on their review branches. When such a task leaves review without landing, the task built on it is parked with a note. See [the worker](worker.md).

## Machine profile and tiers

Each machine has a profile in the store, `config/machines/<machine>.json`: which tiers and roles it takes by itself, what it provides, how many tasks it holds at once, and whether it runs the full gate or a lighter set. You change a profile from any machine. See [The worker](worker.md#machine-profiles).

## Progress and forecast

Every task has a weight: its `estimate`, or a weight derived from how long similar landed tasks took, or 1. A plan's percent is the landed weight over the total, rounded down, so 100% means everything landed. The forecast divides the remaining weight by the weight landed per day over the last 14 days and shows a range of dates, from 1.3 times to 0.7 times that speed. With fewer than three landings in that window it says "no forecast yet". Nothing is written back to the store.

## Reports and the status page

`lk report` writes a progress report as Markdown or one HTML file. `--audience client` has no ids, no names of people or machines, and leaves out anything marked `internal`. `lk status-page` writes `STATUS.md` into the store, so the store's page on the git host shows the dashboard, the results that need a look and your open questions in a phone browser.

## Portfolio

A machine can host several projects. lk keeps the list itself, one entry per workspace it has run in, with a `priority` (lower is more important), and `lk portfolio` shows all of them with their hosts. With several machines, a small portfolio repository says which host works which project. Stores stay separate: lanekit never copies item text from one store to another. See [Configuration](configuration.md#a-portfolio-for-several-hosts).

## Gaps

Optional. A gap is a known shortcoming recorded as a file next to the code it concerns. Tasks can depend on a gap or close one. See [Gaps](gaps.md).
