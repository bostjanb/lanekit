import fs from "node:fs";
import path from "node:path";
import { Refused } from "./errors.mjs";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function takeLock(home, name, what) {
  const file = path.join(home, "locks", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new Refused(`another ${what} is running (pid ${pid})`);
    fs.rmSync(file, { force: true });
  }
}
