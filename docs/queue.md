# How the worker takes work

`lk run` is the worker of a machine. Started outside a lane, one process serves every
project the machine file registers under `projects`, or the project it was started in when
that list does not name it. Nobody hands it a list: it reads each project's store and takes
the next task itself. A shell loop around `lk next --take` and `lk park` used to do this;
those two commands stay for a script that needs them, but the worker is the reference.

## Which lanes

The worker works in `server` and `dev` lanes. A `server` lane is the worker's alone. A `dev`
lane is shared with sessions, so the worker uses it only when nothing shows a session there:
no task claimed by the lane, a clean working tree and no commit that no remote holds. It
never works in a lane that is the project's own checkout (`own`), because it resets and
cleans the lane it works in, unless the lane was registered with `lk lane add <name> --own
--worker`. Such a lane is a `dev` lane: the worker takes it only when it is free as above,
works on the land branch itself and resets it to `origin/<landBranch>` when the task is
published or parked.

A lane where the worker left a journal is continued first, whatever else waits.

## Which task

For each free lane the worker takes the first task that

- is eligible for the lane's kind (SPEC 3): open, dependencies landed, nothing waited on,
  paths free, no serial path held;
- belongs to a plan in state `active`, or to no plan;
- resolves to a model (SPEC 8.1) and fits the machine's profile.

Order: `priority` (lower first); within one priority the task on which the most open tasks
depend, directly or through other open tasks; then the order of SPEC 3.

## How many at once

Projects are served by `priority` in the machine file, then by name. The worker starts a
task only while the tasks claimed by this machine, over all its projects, are fewer than the
profile's `maxActiveLanes`. A paused project (`lk pause`) is passed over. Each started lane
runs its own tick (SPEC 8.3) in the same process; the lanes run side by side.

With a portfolio in the machine file (SPEC 10.6) a paused host rests in every project, a
project that the portfolio does not assign to this host, or whose store has no profile for
it, is left alone, the priorities are the portfolio's, and a project's `lanes` there caps the
tasks held in it.

## When a task stops

- The agent stops at the turn limit with changes in the tree: the same session is resumed
  once. A second stop, or a stop with a clean tree, makes the task `needs-input` and parks
  the work under `refs/wip/<machine>/<lane>/<id>`.
- Any other failure is tried `run.attempts` times, then the task is `needs-input` and
  parked the same way.
- A usage limit pauses the project until the limit resets.

In each case the lane is reset and the worker goes on to the next task.

## When there is nothing to do

The worker looks at the stores again every `run.pollSec` seconds (default 120), and at once
when a lane finishes a task. With `--until-empty` it exits instead, as soon as no lane is
running and none can start, and prints why. With `--once` it makes one pass and waits for
the lanes it started.

With `run.reconcile` set to `true`, each tick first lands the tasks in `review` whose work
git shows as merged (`lk reconcile --apply`, never with `--accept`).

## A bounded run

On the dev machine the worker can work off a few queued tasks and stop:

- `--project <name>` and `--plan <id>`, each repeatable, take only those projects (the names
  of the machine file) and only tasks of those plans. A name nobody knows is an error.
- `--tasks <n>` takes at most `n` tasks. A task the worker continues from its journal is not
  counted.
- `--for 2h` and `--until 18:30` (or `2026-11-30T06:00`) set a deadline.
- At the deadline, at `--tasks`, and at the first Ctrl-C the worker starts nothing more and
  lets the running tasks end. A second Ctrl-C stops them at once and parks them: the work
  goes to `refs/wip/<machine>/<lane>/<id>`, a patch file is written next to the run's log,
  and the task is `open` again with a note that names both.

`--until-empty` ends the run too. `lk run --plan launch --tasks 3` is the usual form.

## Bundles

With a `bundle` block in the project settings, a worker on a machine with the full check
set also lands review work: when `bundle.min` tasks are ready, or when some are and nothing
else is left, it runs `lk bundle` in a free dev lane. See SPEC 7.3.

## One lane

`lk run --lane <name>`, or `lk run` inside a lane's folder, works that lane only. In this
mode a `server` lane also yields to a project of higher priority (SPEC 10.4).
