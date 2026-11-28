# The worker as a service

`lk run` is one process per account and machine. A service keeps it running through a
dropped SSH session, a crash and a restart of the machine, and `lk worker` manages it. Run
every command in the workspace of a project the machine serves.

## Install

```
lk worker install --dry-run     # what would be written and run, nothing done
lk worker install
```

On **Linux** it writes `~/.config/systemd/user/lanekit-worker.service`, runs `systemctl
--user daemon-reload` and `enable --now`, and turns lingering on (`loginctl enable-linger`),
which is what keeps a user service running after logout and starts it at boot. When your
account may not do that it prints the one command to run once with `sudo`.

On **macOS** it writes `~/Library/LaunchAgents/dev.lanekit.worker.plist` and loads it into
your login session with `launchctl bootstrap`. A launchd agent starts when you log in, not
at boot. Its output goes to `$LANEKIT_HOME/logs/worker.log`.

The service runs the node and the lk that installed it, in the workspace, with the `PATH`
of the installing shell. After `git pull` in the checkout of lk the running worker still
has the old code: `lk worker stop`, then `lk worker start`. It is restarted ten seconds
after a failure, not after it ended by itself.

## Day to day

| Command | What it does |
|---|---|
| `lk worker status` | `worker: working`, `idle`, `paused`, `stopped` or `not installed`, with the task of each lane and the age of its heartbeat |
| `lk worker logs` | follow the log (`--lines 100`, `--no-follow`) |
| `lk worker stop` | the worker takes nothing new and ends when its running tasks have ended; it stays stopped |
| `lk worker stop --now` | the running tasks are parked: their work goes to `refs/wip/<machine>/<lane>/<id>`, a patch is written and the task is open again |
| `lk worker start` | start it again |
| `lk worker uninstall` | stop it and remove the unit or the agent |

`stop` is Ctrl-C once and `stop --now` Ctrl-C twice (`docs/queue.md`). A plain `systemctl
stop` or a reboot ends the agent at once and keeps the journal: the worker resumes the same
session when it starts again.

## Pause from anywhere

`lk pause --machine <name> [--reason <text>]` and `lk resume --machine <name>` write a file
in the store, so they work from any machine, whether or not the host answers. The host
reads it at its next poll (`run.pollSec`, 120 seconds by default) and starts nothing while
it is paused; a task already running goes on. `lk worker status` on the host shows the pause.
Stopping or starting the service itself stays a command on the host.

## Tests

The service commands run every program through one seam. A test sets
`LANEKIT_SERVICE_RUNNER` to a script that is run in place of `systemctl`, `loginctl`,
`launchctl`, `journalctl` and `tail`, `LANEKIT_SERVICE_PLATFORM` to `linux` or `darwin`, and
`HOME` to a temporary directory.
