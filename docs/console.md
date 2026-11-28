# The console

`lk ui` is the dashboard as a console you move through with the keyboard. It answers questions, steers plans and hosts, and spends no agent tokens. It runs anywhere inside a workspace and needs no library.

```
lk ui                 # opens on the Overview
lk ui --tab inbox     # opens on a tab: overview, plans, inbox, lanes, hosts
lk ui --who sam       # the inbox of somebody else
```

Without a terminal, or with `--json`, it prints one tab and exits, the inbox unless `--tab` names another. `lk inbox` is the same list for a script or an agent:

<!-- sample:inbox -->
```text
$ lk inbox
DEMO-0007  task  needs-input  waits_on=user  blocks=0  Colour the greeting  yes) Colour by default  no) Plain by default  recommended: no
DEMO-0013  question  open  waits_on=user  blocks=0  Which licence does the greeter carry?  mit) MIT  apache) Apache 2.0  recommended: mit
```
<!-- /sample -->

## The screen

The first line names the tabs, the current one in brackets, with the number of inbox items. The last line lists the keys of the current tab, and the line above it holds one message: what the last key did, or why it was refused.

| Tab | What it lists |
| --- | --- |
| Overview | the dashboard: who holds what, plans, what needs you, what is next, hosts |
| Plans | every plan with its state, bar, percent, weight and tasks in flight; done and dropped plans dimmed |
| Inbox | the open questions and the tasks waiting for input that wait on you, oldest first, each with its options, the recommended one first |
| Lanes | the lanes of the project on this machine: kind, the task held, or whether it is free and why not |
| Hosts | on a machine with a [portfolio](configuration.md#a-portfolio-for-several-hosts): every host, and under it the projects it works, in the host's order |

## Keys everywhere

| Key | Does |
| --- | --- |
| `→` `l` `tab`, `←` `h` `shift+tab` | the next tab, the tab before |
| `↑` `k`, `↓` `j`, `g`, `G` | move the mark; the first row, the last row |
| `enter` | the detail of the marked row: a task or question in full, a plan with its phases and waves, a lane, a host |
| `r` | sync now |
| `?` | every key |
| `q`, `ctrl+c` | quit; `q` closes a detail first |

In a detail, `↑` `↓` scroll a line, `space` and `b` a page, and `q`, `esc` or `enter` close it.

## Inbox: answer

| Key | Does |
| --- | --- |
| `1` to `9` | answers the marked item with that option, as `lk answer <id> <option>` does |
| `n` | a note that goes with the answer; `enter` keeps it, `esc` cancels |

An item without options needs words, so answer it with `lk answer <id> "<text>"`.

## Plans: steer

These work on the marked plan, and in a plan's detail.

| Key | Does | Same as |
| --- | --- | --- |
| `u`, `d` | moves the plan one row up or down | `lk set <key> priority=<n>` |
| `p`, `c` | pause, continue | `lk plan pause`, `lk plan resume` |
| `o` | reopen a done or dropped plan | `lk plan reopen` |
| `x` | drop, after `y` and `enter` | `lk plan drop` |
| `w` | send it back to draft with a note | `lk plan rework --note` |
| `a` | sequence it: type `add <ref>` or `rm <ref>` | `lk plan after <key> add\|rm <ref>` |
| `n` | a new draft plan: type its title | `lk plan new --draft` |

In the detail of a task, `p` sets its priority and `t` its tier; an empty value removes the key. The console does not change a task's paths, dependencies or state.

## Hosts: who works what

The mark rests on a host or on one of its projects.

| Key | On | Does | Same as |
| --- | --- | --- | --- |
| `p`, `c` | a host | pause it for all its projects, continue | `lk host pause`, `lk host resume` |
| `p`, `c` | a project | pause that project on that host only, continue | `lk host pause <host> --project <p>` |
| `u`, `d` | a project | move it up or down in the host's order | `lk project priority <p> <n> --host <host>` |
| `n` | a project | how many lanes the host gives it | `lk host lanes <host> <n> --project <p>` |
| `a` | a host | assign a project: type `<project> [lanes]` | `lk host assign` |
| `x` | a project | take it off the host, after `y` and `enter` | `lk host unassign` |

A priority marked `*` is the host's own and replaces the portfolio's on that host. A host shows as `working`, `idle`, `paused`, `no heartbeat`, `no profile`, or `unknown` when this machine has no store of the host's projects.

## What a key writes

Every key that changes something makes one commit, through the same function as the command named beside it, with the same commit subject. What the command refuses, the console refuses with the same words on the message line. After a write the console reads the store again.

The console reads the local checkout every 5 seconds and syncs in a process of its own every 30 seconds, so a slow remote never holds a key back.
