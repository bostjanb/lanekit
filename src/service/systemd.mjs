import path from "node:path";

export const UNIT = "lanekit-worker.service";

const quote = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const SERVICE = ["systemctl", "--user"];

export function unitFile(cfg) {
  return path.join(cfg.home, ".config", "systemd", "user", UNIT);
}

// The memory cap holds the worker with its agents and checks: past MemoryHigh the kernel
// reclaims hard, at MemoryMax it kills the largest process inside the unit, and with
// OOMPolicy=continue the worker goes on instead of the host freezing.
export function unitText(cfg) {
  return [
    "[Unit]",
    "Description=lanekit worker",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${cfg.workdir.replace(/%/g, "%%")}`,
    ...Object.entries(cfg.env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`),
    `ExecStart=${quote(cfg.node)} ${quote(cfg.lk)} run`,
    "Restart=on-failure",
    "RestartSec=10",
    ...(cfg.memory ? [`MemoryHigh=${cfg.memory.high}M`, `MemoryMax=${cfg.memory.max}M`] : []),
    "OOMPolicy=continue",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function linger(cfg, io, out) {
  const asked = io.run(["loginctl", "show-user", cfg.user, "--property=Linger", "--value"]);
  if (!io.dry && asked.code === 0 && asked.stdout.trim() === "yes") return;
  const enable = ["loginctl", "enable-linger", cfg.user];
  if (io.run(enable).code === 0) return;
  out.push(`the worker stops when you log out until lingering is on; run once: sudo ${enable.join(" ")}`);
}

export const systemd = {
  kind: "systemd user service",
  file: unitFile,
  text: unitText,

  install(cfg, io) {
    const out = [];
    io.write(unitFile(cfg), unitText(cfg));
    for (const step of [["daemon-reload"], ["enable", "--now", UNIT]]) {
      const r = io.run([...SERVICE, ...step]);
      if (r.code !== 0) out.push(`systemctl ${step[0]} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    }
    linger(cfg, io, out);
    return out;
  },

  uninstall(cfg, io) {
    io.run([...SERVICE, "disable", "--now", UNIT]);
    io.remove(unitFile(cfg));
    io.run([...SERVICE, "daemon-reload"]);
    return [];
  },

  start: (cfg, io) => io.run([...SERVICE, "start", UNIT]),

  // SIGINT, not systemctl stop: the worker finishes its running tasks (once) or parks them
  // (twice), and a worker that ended by itself is not restarted (Restart=on-failure).
  signal: (cfg, io, name) => io.run([...SERVICE, "kill", `--signal=${name}`, "--kill-whom=main", UNIT]),

  query(cfg, io) {
    const r = io.run([...SERVICE, "show", UNIT, "--property=LoadState,ActiveState,SubState,MainPID"]);
    const p = Object.fromEntries(r.stdout.split("\n").map((l) => l.split(/=(.*)/s)).filter((a) => a.length > 1));
    if (r.code !== 0 || p.LoadState === undefined || p.LoadState === "not-found") return { state: "not installed", pid: null };
    const pid = Number(p.MainPID) > 0 ? Number(p.MainPID) : null;
    if (p.ActiveState === "active") return { state: "running", pid };
    if (p.ActiveState === "activating") return { state: "restarting", pid: null };
    return { state: "stopped", pid: null };
  },

  logs: (cfg, io, { lines, follow }) => io.run(["journalctl", "--user", "-u", UNIT, "-n", String(lines), ...(follow ? ["-f"] : [])], { inherit: true }),
};
