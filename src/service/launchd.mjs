import fs from "node:fs";
import path from "node:path";

export const LABEL = "dev.lanekit.worker";

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plistFile(cfg) {
  return path.join(cfg.home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

export function plistText(cfg) {
  const env = Object.entries(cfg.env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xml(cfg.node)}</string>`,
    `    <string>${xml(cfg.lk)}</string>`,
    "    <string>run</string>",
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xml(cfg.workdir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${xml(cfg.logFile)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xml(cfg.logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

const domain = (cfg) => `gui/${cfg.uid}`;
const target = (cfg) => `${domain(cfg)}/${LABEL}`;

export const launchd = {
  kind: "launchd agent",
  file: plistFile,
  text: plistText,

  // A launchd agent starts when the account logs in, not at boot: a Mac that restarts
  // without anybody logging in does not run the worker.
  // launchd has no memory limit for an agent, so a profile's memoryMaxMb only gets a note.
  install(cfg, io) {
    const out = [];
    if (cfg.memoryFromProfile) out.push("launchd has no memory limit: memoryMaxMb and memoryHighMb of the profile apply to systemd only");
    io.write(plistFile(cfg), plistText(cfg));
    io.run(["launchctl", "bootout", target(cfg)]);
    const r = io.run(["launchctl", "bootstrap", domain(cfg), plistFile(cfg)]);
    if (r.code !== 0) out.push(`launchctl bootstrap failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    return out;
  },

  uninstall(cfg, io) {
    io.run(["launchctl", "bootout", target(cfg)]);
    io.remove(plistFile(cfg));
    return [];
  },

  start(cfg, io) {
    const r = io.run(["launchctl", "kickstart", target(cfg)]);
    return r.code === 0 ? r : io.run(["launchctl", "bootstrap", domain(cfg), plistFile(cfg)]);
  },

  // SIGINT: the worker finishes its running tasks (once) or parks them (twice), and a worker
  // that ended by itself is not restarted (KeepAlive SuccessfulExit false).
  signal: (cfg, io, name) => io.run(["launchctl", "kill", name, target(cfg)]),

  query(cfg, io) {
    const r = io.run(["launchctl", "print", target(cfg)]);
    if (r.code !== 0) return { state: io.exists(plistFile(cfg)) ? "stopped" : "not installed", pid: null };
    const pid = /^\s*pid = (\d+)/m.exec(r.stdout);
    if (pid) return { state: "running", pid: Number(pid[1]) };
    return { state: /state = (spawn scheduled|waiting)/.test(r.stdout) ? "restarting" : "stopped", pid: null };
  },

  logs(cfg, io, { lines, follow }) {
    if (!io.dry && !fs.existsSync(cfg.logFile)) {
      fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true });
      fs.writeFileSync(cfg.logFile, "");
    }
    return io.run(["tail", "-n", String(lines), ...(follow ? ["-f"] : []), cfg.logFile], { inherit: true });
  },
};
