import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Everything the service commands do to the machine goes through here: running a program,
// writing or removing a file, sleeping. A test sets LANEKIT_SERVICE_RUNNER to a script that
// is run in place of every program, with the program and its arguments as its own, so
// systemctl, loginctl, launchctl and journalctl are never reached. With `dry` nothing runs
// and nothing is written: the steps are only collected in `shown`.
export function makeIo({ dry = false, env = process.env } = {}) {
  const shown = [];
  const wrap = env.LANEKIT_SERVICE_RUNNER;
  return {
    dry,
    shown,
    run(argv, { inherit = false } = {}) {
      if (dry) {
        shown.push(argv.join(" "));
        return { code: 0, stdout: "", stderr: "" };
      }
      const full = wrap ? [wrap, ...argv] : argv;
      const r = spawnSync(full[0], full.slice(1), { encoding: "utf8", stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
      return { code: r.error ? 127 : (r.status ?? 128), stdout: r.stdout ?? "", stderr: r.stderr ?? r.error?.message ?? "" };
    },
    write(file, text) {
      if (dry) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
    remove(file) {
      if (!dry) fs.rmSync(file, { force: true });
    },
    exists: (file) => fs.existsSync(file),
    sleep(ms) {
      if (!dry) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
  };
}
