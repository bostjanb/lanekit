// Run by the scripts of an agent's PATH shim (SPEC 13.5): `heavy-shim.mjs <dir> <name> <args...>`.
// Finds the real <name> on PATH without <dir>, waits for the heavy slot when the command
// line matches a heavy prefix and no ancestor holds it, and runs it with the slot marked held.
import fs from "node:fs";
import path from "node:path";
import { SHIM_ENV, hold, runChild } from "../heavy.mjs";

const [dir, name, ...args] = process.argv.slice(2);

const same = (a, b) => {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
};

function which(command) {
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!d || same(d, dir)) continue;
    const file = path.join(d, command);
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch {}
  }
  return null;
}

function settings() {
  try {
    return JSON.parse(process.env[SHIM_ENV] ?? "null");
  } catch {
    return null;
  }
}

const real = which(name);
if (!real) {
  process.stderr.write(`${name}: command not found\n`);
  process.exit(127);
}
const held = await hold(settings(), [name, ...args].join(" "));
let code;
try {
  code = await runChild([real, ...args], held.env);
} finally {
  held.release();
}
process.exit(code);
