# lanekit

lanekit plans and coordinates work on one software project that is worked in several places at once: several clones of the repository, on one machine or on several, by people and by coding agents. It is for a developer or a small team who run more than one agent session, or more than one machine, and want one true picture of who holds what, what may start next and what waits on a person.

The plan lives in a plain git repository as small Markdown files. There is no server, no database and no account. lanekit is one command line tool, `lk`; it needs git and Node 22 or newer and has no dependencies.

<!-- sample:overview -->
```text
$ lk
demo  ·  laptop  ·  2026-01-15 09:30 UTC  ·  synced 0m ago
hint: 2 questions wait on you: lk ui

Now
laptop:a  DEMO-0006  Greet in the language of the machine  1h
laptop:b  1 in review, oldest 8h, 1 needs a look: lk results

Plans
greeter  █████▓▓▓▓▓▓░░░░░░░░░   27%  3/11  3 in flight  waiting on user (2)  Greeter 1.0
overall  █████▓▓▓▓▓▓░░░░░░░░░   27%  landed in 7 days: 3

Needs you (2)
Colour the greeting                                                                        DEMO-0007
Which licence does the greeter carry?                                                      DEMO-0013

Next up
Print usage with --help                                                                    DEMO-0008
Read defaults from a config file                                                           DEMO-0009

Hosts
laptop  working  DEMO-0006 1h  no heartbeat

Lanes and hosts
laptop      1 working  7d 3  14d 3  claim to review n/a  claim to landed 6h  share 100%
  laptop:a  DEMO-0006 1h  no history yet
  laptop:b  idle since 2026-01-14 21:30  no history yet
```
<!-- /sample -->

That is `lk` in the demo workspace: who holds what, how far each plan is, what waits on you, what may start next. `█` is landed work, `▓` is work in flight.

## Try it in a minute

```
git clone <this repository> lanekit
cd lanekit && npm link        # puts lk on your PATH
lk demo ~/lanekit-demo        # a throwaway workspace with a sample plan
cd ~/lanekit-demo
lk                            # the dashboard above
lk ui                         # the same as a console; a number key answers a question
```

`lk demo --remove ~/lanekit-demo` deletes it again.

## How it is organised

```mermaid
flowchart TB
  subgraph host["Git host: everything that is shared"]
    repo[("project repository<br>your code and its gap register<br>branches lane/*, review/*")]
    store[("store<br>items: tasks and questions<br>plans, project settings, agent rules<br>one profile per machine")]
    portfolio[("portfolio, optional<br>which machine works which project")]
  end
  subgraph machine["Machine, such as laptop: lk and its workspaces"]
    subgraph ws["Workspace: one folder per project"]
      wsfile["lanekit.json<br>names the project and its store"]
      plans["plans/<br>plan documents"]
      code["code/<br>main checkout"]
      lanes["lanes/a, lanes/b<br>full clones, one task each"]
    end
    session["person or agent session"]
    worker["worker: lk run"]
    home["lanekit home<br>store checkout, the list of workspaces, locks"]
  end
  other["other machines<br>the same layout"]

  plans -->|"lk plan apply"| store
  session -->|"lk start, lk land"| lanes
  worker -->|"takes free lanes"| lanes
  code & lanes <-->|"clone, push branches"| repo
  home <-->|"every lk command syncs"| store
  wsfile -.->|"points at"| store
  other <-->|"sync"| store
  other <--> repo
  portfolio -.->|"assigns projects"| machine
```

Two git repositories hold everything that is shared: your project and the store, which holds the plan. Each machine runs `lk` and keeps one workspace folder per project. A plan document in `plans/` becomes tasks in the store with `lk plan apply`. A person or an agent session claims a task in a free lane with `lk start`, and every machine sees the claim at its next sync. The work is committed on the lane's branch, and `lk land` runs the gate, pushes and marks the task landed. The worker, `lk run`, does the same by itself in free lanes, within what the machine's profile in the store allows. [Concepts](docs/concepts.md) explains each word in a paragraph.

## Your own project in five minutes

```
cd ~/dev/demo                 # a checkout with a remote named origin
lk init                       # asks for each value and shows what it detected
cd ../demo-workspace/lanes/a  # the first lane, a clone you work in
lk new task --title "Write the parser" --paths src/parser/
lk start                      # claims the task, puts the lane on a fresh branch
# ... work and commit ...
lk land                       # rebase, run the gate, push, mark the task landed
```

`lk init` makes a workspace folder next to the checkout, with the main checkout and the lanes inside, and keeps the plan and the settings in a branch `lanekit/store` of your remote. Nothing is written to your project's own branches. [Getting started](docs/getting-started.md) walks through it, with a first plan of several tasks.

## The simple way: through an agent

You do not have to type the commands. Start a coding agent in a lane and say:

```
Run `lk agent-guide` and follow it. Take the next task with `lk start --tier <your tier>`,
read `lk brief <id>`, do the work and hand it back the way the guide says.
If a decision is mine, ask it with `lk block` and stop.
```

`lk brief` gives the agent one task in one document, a `tier` on a task keeps a small model away from work meant for a large one, and `lk results` shows you only the finished tasks that need a look. [Working through an agent](docs/with-an-agent.md) has the session hook and prompts to copy for setting up, planning and reviewing.

## The daily loop

```mermaid
flowchart LR
  plan["plan document"] -->|lk plan apply| open["open tasks"]
  open -->|lk start| lane["a lane works one task"]
  lane -->|lk ask, lk block| you["a question waits on you"]
  you -->|lk answer| open
  lane -->|lk land| landed["landed on the work branch"]
  lane -->|lk done| review["in review"]
  review -->|"lk accept, lk bundle"| landed
```

A task names the files it owns, so two tasks that would edit the same files never run at the same time, and a task starts only when what it depends on has landed. A gate, such as your test command, runs before anything is pushed. A machine can also work by itself: `lk run` takes tasks, starts an agent for each and publishes the work for review. See [The daily loop](docs/daily-loop.md) and [The worker](docs/worker.md).

## How it differs

Most tools that run several coding agents work on one machine, in worktrees of one clone, for the length of one session. lanekit differs in four ways:

- **Several machines.** The plan is a git repository, so a laptop and a server see the same claims. A machine that was off catches up at its next command.
- **Full clones, not worktrees.** Each lane has its own installed dependencies, build output and running services.
- **The plan outlives the session.** Tasks, questions, dependencies and results are files with a history. A new session reads one brief and continues.
- **People are part of it.** A decision is a question with options that blocks exactly the tasks that need it, and you answer it with one key.

It does not replace your git host, your CI or your issue tracker, and it makes no model calls of its own.

## Documentation

| Page | |
| --- | --- |
| [Getting started](docs/getting-started.md) | install, the demo, your project, a first plan and task |
| [Working through an agent](docs/with-an-agent.md) | the session hook, the agent guide, prompts to copy |
| [Concepts](docs/concepts.md) | store, lane, task, question, plan, gate, in a paragraph each |
| [The daily loop](docs/daily-loop.md) | branches, review, bundles, steering |
| [The worker](docs/worker.md) | a machine that works by itself, and machine profiles |
| [The console](docs/console.md) | `lk ui`: answer and steer with single keys |
| [Configuration](docs/configuration.md) | every setting and its default |
| [Commands](docs/commands.md) | every command, generated from `lk help` |

[All pages](docs/index.md). [SPEC.md](SPEC.md) is the normative reference and [CHANGELOG.md](CHANGELOG.md) says what changed.

## Status

lanekit is pre-1.0. Command names, flags, settings and file formats may change between minor versions, and the changelog says when they do. The least proven parts are the worker with its recovery rules and the handling of several projects and hosts: both have tests, including kill-and-resume tests with a fake agent, and little use in real projects.

CI runs on Linux with Node 22 and 24. macOS works. Windows is not supported, because lane, gate and service commands run through `sh -c`.

## Contributing

Issues and pull requests are welcome; please include the output of the command and of `lk --version`. There is no support promise. [CONTRIBUTING.md](CONTRIBUTING.md) says how to run the tests (`npm test`) and what the code style is.

## Licence

MIT. See [LICENSE](LICENSE).
