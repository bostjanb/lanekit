import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Every temporary folder of this test process, and of the processes it starts, goes under
// one folder that is removed when the process ends.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-test-")));
process.env.TMPDIR = base;
process.on("exit", () => fs.rmSync(base, { recursive: true, force: true }));
