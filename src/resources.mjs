import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";

export function parseVmStat(text) {
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return null;
  let pages = 0;
  for (const key of ["free", "inactive", "purgeable", "speculative"]) {
    const m = new RegExp(`^Pages ${key}:\\s+(\\d+)\\.`, "m").exec(text);
    if (!m) return null;
    pages += Number(m[1]);
  }
  return (pages * Number(size[1])) / 1024 / 1024;
}

export function freeMemMb() {
  if (process.platform === "linux") {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (m) return Number(m[1]) / 1024;
  }
  if (process.platform === "darwin") {
    try {
      const mb = parseVmStat(execFileSync("vm_stat", { encoding: "utf8" }));
      if (mb !== null) return mb;
    } catch {}
  }
  return os.freemem() / 1024 / 1024;
}

export function freeDiskGb(dir) {
  const s = fs.statfsSync(dir);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

export function shortOf(runner, laneDir) {
  const mem = freeMemMb();
  if (mem < runner.minFreeMemMb) return `free memory ${Math.round(mem)} MB is below ${runner.minFreeMemMb} MB`;
  const disk = freeDiskGb(laneDir);
  if (disk < runner.minFreeDiskGb) return `free disk ${disk.toFixed(1)} GB is below ${runner.minFreeDiskGb} GB`;
  return null;
}
