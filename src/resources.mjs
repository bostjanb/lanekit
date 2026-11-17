import fs from "node:fs";
import os from "node:os";

export function freeMemMb() {
  if (process.platform === "linux") {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (m) return Number(m[1]) / 1024;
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
