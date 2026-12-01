# Working through an agent

You do not have to type `lk` commands yourself. A coding agent in a terminal session can run them: you say what you want, the agent runs the command and tells you what happened. This page shows how to set that up and gives prompts to copy.

The examples use Claude Code. Any agent that runs shell commands in a folder works the same way; only the session hook is specific.

## What the agent needs

**The status at the start of a session.** `lk agent-guide --hook` prints a Claude Code `SessionStart` hook:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "lk status --brief --lane 2>/dev/null || true" } ] }
    ]
  }
}
```

Merge it into your user settings, `~/.claude/settings.json`, not the project's. A session that starts inside a lane then begins with a few lines: the lane, the task it holds, the counts, the next tasks and the hints. A session anywhere else gets nothing. lanekit prints the hook and never writes a settings file.

**The guide.** `lk agent-guide` prints a short guide for the agent: the loop of one task, the result file, how to ask instead of guess, and what never to do. It is [agent-guide.md](agent-guide.md). Point your project's agent instructions at the command instead of copying the text, so the agent always reads the guide of the lk it runs:

```
Before you work on a task, run `lk agent-guide` and follow it.
```

**The workspace guide.** Rules of your project that every session should know go into `config/agents/AGENTS.md` of the store. `lk workspace sync` writes them to `AGENTS.md` at the workspace root with a `CLAUDE.md` that imports it, and `lk sync` keeps both current on every machine. See [Configuration](configuration.md#settings-in-the-store).

**One document per task.** `lk brief <id>` prints everything about one task: the text, the exit criterion, the branch to start from, the plan context, what its dependencies delivered, open questions and the project's rules for agents. The agent reads this and not the whole plan.

## Where to start the session

- **In a lane** (`<workspace>/lanes/a`) to work a task. The lane is the agent's working copy; one lane works one task at a time.
- **At the workspace root** to plan, to look at the state, or to hand out work. Read commands work there, and `lk start` at the root claims in the first free lane and prints its path. A session there can also work that task without changing folder: it edits the files under the printed path, and every command that names the task runs in the lane that holds its claim, `lk land DEMO-0008` included. Inside another lane such a command is refused and names the lane that holds the claim.

## Prompts to copy

Set a project up:

```
Set this repository up for lanekit. Run `lk init`, show me each value it detected
and ask me before you accept one that looks wrong. Then show me `lk`.
```

Write a plan:

```
Read docs/getting-started.md of lanekit, section "A first plan". Write a plan
document plans/<key>.md for: <what you want built>. One task per piece of work a
single session can finish, each with paths, an exit criterion and a tier. Put
every decision that is mine into a question with options. Run `lk plan check`
until it is clean and show me the waves. Do not apply it before I say so.
```

Work the next task (in a lane):

```
Run `lk agent-guide` and follow it. Take the next task with
`lk start --tier <your tier>`, read `lk brief <id>`, do the work, and hand it
back the way the guide says. If a decision is mine, ask it with `lk block` and stop.
```

Work one named task:

```
Run `lk agent-guide`, then `lk start DEMO-0008 --tier <your tier>` and
`lk brief DEMO-0008`. Do that task only.
```

See what is blocked:

```
Run `lk inbox --format md` and `lk results`. Tell me in plain words what waits
on me, what each answer would unblock, and which finished tasks need a look.
```

Answer and steer:

```
Answer DEMO-0013 with mit. Pause the plan greeter. Move DEMO-0009 to priority 10.
Use the lk command for each and name it to me.
```

Review a task that is in review:

```
Run `lk brief DEMO-0005`. It is in review, so the brief is the review brief:
check out the review branch it names, attack what the builder listed first, and
tell me whether to accept it. Do not land it.
```

## Tiers: the right model for the task

A task can say how strong a session it needs with `tier`. The tiers are an ordered list in the project settings, weakest first; the default is `fast`, `standard`, `deep`. A session passes its own tier when it claims: `lk start --tier standard`. lk refuses a task above that tier, so a cheap model never takes work meant for a strong one. A task without a tier counts as the strongest.

Tell each agent its tier in your instructions, for example: "Claim with the tier of the model you run on: the small model `fast`, the middle one `standard`, the large one `deep`."

## What comes back

The agent hands a task back with `lk done <id> --result-file result.txt`. The result file says what was built, which checks ran, which guards were proven by breaking them, what a reviewer should attack first and what was not verified. A failing check marks the result red, and a red task cannot land without `--force`.

`lk results` is your digest: it prints in full only the tasks that need attention and folds the rest into one line.

## Without a session at all

- [The console](console.md), `lk ui`, answers questions and steers plans with single keys and spends no tokens.
- [The worker](worker.md), `lk run`, takes tasks by itself, starts the agent for each one and publishes the work for review.
