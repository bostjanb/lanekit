#!/usr/bin/env node
// Stands in for systemctl, loginctl, launchctl, journalctl and tail (LANEKIT_SERVICE_RUNNER):
// records "<program> <arguments>" in $FAKE_SERVICE_LOG and answers from the rules in
// $FAKE_SERVICE_RULES, [{ match, code, stdout, stderr }], the first whose match starts the line.
import fs from "node:fs";

const line = process.argv.slice(2).join(" ");
fs.appendFileSync(process.env.FAKE_SERVICE_LOG, `${line}\n`);
const rules = process.env.FAKE_SERVICE_RULES ? JSON.parse(process.env.FAKE_SERVICE_RULES) : [];
const rule = rules.find((r) => line.startsWith(r.match)) ?? {};
if (rule.stdout) process.stdout.write(rule.stdout);
if (rule.stderr) process.stderr.write(rule.stderr);
process.exit(rule.code ?? 0);
