import fs from "node:fs";
import path from "node:path";
import { UsageError } from "./errors.mjs";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function controlFile(machineName) {
  if (!NAME.test(machineName)) throw new UsageError(`invalid machine name ${machineName}`);
  return `control/${machineName}.json`;
}

export function readControl(storeDir, machineName) {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(storeDir, controlFile(machineName)), "utf8"));
    return { pausedUntil: json.pausedUntil ?? null, reason: json.reason ?? "" };
  } catch (e) {
    if (e instanceof UsageError) throw e;
    return { pausedUntil: null, reason: "" };
  }
}

export function pausedNow(control, now = Date.now()) {
  if (control.pausedUntil !== null) return Date.parse(control.pausedUntil) > now;
  return control.reason !== "";
}

export function writeControl(store, machineName, control, message) {
  const file = controlFile(machineName);
  store.write(() => ({ writes: { [file]: `${JSON.stringify(control, null, 2)}\n` }, message, result: null }));
}

export function readControls(storeDir) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(storeDir, "control")).filter((n) => n.endsWith(".json") && NAME.test(n.slice(0, -5))).sort();
  } catch {
    return [];
  }
  return names.map((n) => ({ machine: n.slice(0, -5), ...readControl(storeDir, n.slice(0, -5)) }));
}
