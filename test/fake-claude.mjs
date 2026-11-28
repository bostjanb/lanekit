#!/usr/bin/env node
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const file = process.env.FAKE_SCENARIO;
const scenario = JSON.parse(fs.readFileSync(file, "utf8"));
const counter = `${file}.n`;
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
fs.writeFileSync(counter, String(n + 1));
const prompt = argv[argv.indexOf("-p") + 1];
fs.appendFileSync(`${file}.calls`, `${JSON.stringify({ n, argv, prompt, cwd: process.cwd() })}\n`);
const step = scenario.steps[n];
if (!step) {
  console.error(`fake claude: no scenario step ${n}`);
  process.exit(3);
}
const outcomePath = /Outcome file: (\S+)/.exec(prompt)?.[1];
const resultPath = /Result file: (\S+)/.exec(prompt)?.[1];

if (step.shell) execSync(step.shell, { stdio: "ignore" });
for (const c of step.commit ?? []) {
  fs.writeFileSync(path.join(process.cwd(), c.file), c.text ?? "x\n");
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["commit", "-q", "-m", `feat: ${c.file}`]);
}
if (step.dirty) fs.writeFileSync(path.join(process.cwd(), step.dirty), "scratch\n");
if (step.result !== undefined && resultPath) fs.writeFileSync(resultPath, step.result);
if (step.outcome) fs.writeFileSync(outcomePath, JSON.stringify(step.outcome));
if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
if (step.hang) {
  fs.writeFileSync(`${file}.pid`, String(process.pid));
  process.on("SIGTERM", () => {
    fs.writeFileSync(`${file}.sigterm`, "1");
    process.exit(143);
  });
  setTimeout(() => process.exit(9), 60000);
} else {
  const failed = step.exit !== undefined && step.exit !== 0;
  console.log(
    JSON.stringify({
      type: "result",
      ...(step.subtype ? { subtype: step.subtype } : {}),
      is_error: failed,
      result: step.error ?? "done",
      session_id: argv[argv.indexOf("--session-id") + 1] ?? argv[argv.indexOf("--resume") + 1],
      num_turns: 3,
      ...(step.noCost ? {} : { total_cost_usd: 0.01 }),
    }),
  );
  process.exit(step.exit ?? 0);
}
