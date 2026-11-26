# A lane queue that feeds itself

A queue is a shell loop that runs an agent on one task after another in one lane, without
`lk run`. It used to work only a list of entries fed by hand, and it stopped when the list
was empty. With `lk next --take` (SPEC 3) it asks the store for the next task when the list
is empty, and claims it in the same step. With `lk park` (SPEC 5) a task that stops or fails
goes back to the store with a note that says where its work is, and the queue continues.

The kit holds no copy of a deployed queue script. This file is the reference, and
`test/queue.test.mjs` runs the loop below against a fixture store with a stub agent. A
deployed script can replace `finish` (what happens when a task is done) and the prompts; it
keeps the rest.

## Entries

One entry is one line `<id>:<plan>:<model>`. `<plan>` is the plan key, or `-` for a task
without a plan. `<model>` is the model the agent runs on; it is last because a model name
may hold `:`. Split it like this:

```sh
id=${entry%%:*}
rest=${entry#*:}
plan=${rest%%:*}
model=${rest#*:}
```

`lk next --take` prints exactly one such line, so a taken entry and a hand-fed entry are
worked the same way, with one difference: a taken entry is already claimed by the lane. The
per-task step must not claim it again; `lk claim` and `lk start` refuse a claimed task.

## What `--take` never takes

- a task that is not eligible (SPEC 3): not `open`, waiting on someone (`waits_on`), with a
  dependency that is not resolved (an unanswered question included), for another kind of
  lane, or with paths that overlap a `claimed` or `review` task;
- a task stronger than `--max-tier`, by the order of `agent.tiers`. A task without `tier`
  counts as the strongest tier;
- a task with no model to run on (SPEC 8.1);
- a task named in `--skip <ids>`. The queue names the tasks it parked in this run, so it
  does not take the same failing task again at once;
- a task of another project's store: the command reads only the store of the project it runs
  in, so each organisation's lanes see only their own store.

`--take` also refuses (exit 2) while the actor still holds a `claimed` task. A lane works one
task at a time: the queue finishes or parks a task before it takes the next one. A queue
that starts while its actor holds a claim, for example after a crash, stops and reports the
held task. `--allow-held` turns this check off for a lane that must take a second task.

Two lanes that take at the same time never get the same task: the selection runs inside the
store write, and a write that loses the push race selects again.

## When the agent stops or fails

The queue records `HEAD` as the base before the agent starts. After each agent run it sorts
the run by the agent's JSON output and exit code:

| Run | The queue |
| --- | --- |
| done, clean tree | `finish`: `lk done <id> --commits <base>..HEAD` |
| done, uncommitted changes | parks the task |
| turn limit (`subtype` `error_max_turns`), uncommitted changes, first stop | resumes the same session once |
| turn limit after the resume, or with a clean tree | parks the task |
| any other failure | parks the task, without a resume |

To park a task the queue:

1. stages every change and saves `git diff --cached --binary <base>` as `<id>.patch` in the
   runs folder, beside the agent's output `<id>.json` and its log `<id>.log`. The patch
   holds the agent's commits and its uncommitted changes. The queue commits nothing;
2. runs `lk park <id> --note <why and where> --patch <file>`. The task goes back to `open`
   through the same change as `lk release`, and its file gets a `## Parked` section with
   the note, the patch path and who held it;
3. resets the lane to the base and removes untracked files, so the next task starts on a
   clean tree;
4. adds the id to `--skip` and takes the next task.

When the patch cannot be saved, or `lk park` fails, the queue stops and leaves the lane as it
is. It never resets a lane whose work is not saved and recorded.

To pick the work up again, apply the patch on the base: `git apply --index <id>.patch`.

## Exit codes

| Code | Meaning | The queue |
| --- | --- | --- |
| 0 | one task claimed; the entry is on stdout | works the entry, then asks again |
| 3 | nothing fits | stops |
| 2 | the store refused: the actor holds a claim, or the push kept failing | stops and reports the message |
| 1 | usage error | stops and reports the message |

## Reference loop

```sh
#!/usr/bin/env bash
# queue.sh <lane-dir> <actor> <max-tier> [<id>:<plan>:<model> ...]
# QUEUE_AGENT     the agent command (default claude)
# QUEUE_MAX_TURNS the agent's turn limit (default 250)
# QUEUE_RUNS      the folder for agent output and patches, outside the lane
set -u
lane=$1 actor=$2 tier=$3
shift 3
agent=${QUEUE_AGENT:-claude}
turns=${QUEUE_MAX_TURNS:-250}
runs=${QUEUE_RUNS:-${LANEKIT_HOME:-$HOME/.local/share/lanekit}/queue/$(basename "$lane")}
mkdir -p "$runs" || exit 1
skip=""

in_lane() { (cd "$lane" && "$@"); }
dirty() { [ -n "$(git -C "$lane" status --porcelain)" ]; }

# One agent run on <id>. Prints done, turns or failed.
agent_run() {
  local id=$1 model=$2 session=$3 how=$4 prompt code
  if [ "$how" = start ]; then
    prompt="Work on task $id of this project's lanekit store (lk show $id). Commit your work and leave the working tree clean."
    set -- --session-id "$session"
  else
    prompt="You stopped at the turn limit. Continue task $id and finish it."
    set -- --resume "$session"
  fi
  in_lane "$agent" -p "$prompt" --model "$model" --max-turns "$turns" --output-format json \
    --permission-mode auto "$@" >"$runs/$id.json" 2>>"$runs/$id.log"
  code=$?
  node -e '
    const [file, code] = process.argv.slice(1);
    let r = null;
    try {
      const p = JSON.parse(require("fs").readFileSync(file, "utf8"));
      r = Array.isArray(p) ? p.at(-1) : p;
    } catch {}
    console.log(r?.subtype === "error_max_turns" ? "turns" : code === "0" && r && r.is_error !== true ? "done" : "failed");
  ' "$runs/$id.json" "$code"
}

# Save all work since <base> as a patch beside the result, give the task back with a note,
# and return the lane to <base>. Commits nothing.
park_work() {
  local id=$1 base=$2 why=$3 patch="$runs/$id.patch"
  if ! { git -C "$lane" add -A && git -C "$lane" diff --cached --binary "$base" >"$patch"; }; then
    echo "queue: cannot save the work of $id; lane left as it is" >&2
    exit 1
  fi
  if [ -s "$patch" ]; then
    in_lane lk park "$id" --note "$why. The work is in a patch on $(hostname), on base $base." --patch "$patch"
  else
    rm -f "$patch"
    in_lane lk park "$id" --note "$why. The lane had no changes."
  fi || {
    echo "queue: lk park $id failed; lane left as it is" >&2
    exit 1
  }
  git -C "$lane" reset -q --hard "$base" && git -C "$lane" clean -fdq || exit 1
  skip="${skip:+$skip,}$id"
}

# The deployed success step. It may push the commits before it hands the task over.
finish() {
  local id=$1 base=$2
  in_lane lk done "$id" --commits "$base..$(git -C "$lane" rev-parse HEAD)" || exit 1
}

# $2 is "taken" when lk next --take already claimed the task.
work() {
  local entry=$1 claimed=$2
  local id=${entry%%:*} rest=${entry#*:}
  local model=${rest#*:} base session outcome resumed=no
  if [ "$claimed" != taken ] && ! in_lane lk claim "$id" --as "$actor"; then
    echo "queue: cannot claim $id; skipping it" >&2
    return
  fi
  base=$(git -C "$lane" rev-parse HEAD) || exit 1
  session=$(node -e 'console.log(crypto.randomUUID())')
  outcome=$(agent_run "$id" "$model" "$session" start)
  if [ "$outcome" = turns ] && dirty; then
    resumed=yes
    outcome=$(agent_run "$id" "$model" "$session" resume)
  fi
  case $outcome in
    done)
      if dirty; then
        park_work "$id" "$base" "The agent finished but left uncommitted changes"
      else
        finish "$id" "$base"
      fi
      ;;
    turns)
      if [ "$resumed" = yes ]; then
        park_work "$id" "$base" "The agent stopped at the turn limit again after one resume"
      else
        park_work "$id" "$base" "The agent stopped at the turn limit with a clean tree"
      fi
      ;;
    *) park_work "$id" "$base" "The agent run failed; see $runs/$id.log and $runs/$id.json" ;;
  esac
}

for entry in "$@"; do
  work "$entry" hand-fed
done

while :; do
  entry=$(in_lane lk next --take --as "$actor" --max-tier "$tier" ${skip:+--skip "$skip"})
  code=$?
  if [ "$code" -eq 3 ]; then
    echo "queue: nothing to take for tier $tier; stopping"
    break
  fi
  if [ "$code" -ne 0 ]; then
    echo "queue: lk next --take exited $code; stopping" >&2
    exit "$code"
  fi
  work "$entry" taken
done
```

`<max-tier>` is the tier of the model the lane runs, one of `agent.tiers` in `lanekit.json`.
How the lead session learns that a queue ended is a separate rule.
