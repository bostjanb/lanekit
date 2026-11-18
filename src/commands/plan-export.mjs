import fs from "node:fs";
import { UsageError } from "../errors.mjs";
import { exportDoc } from "../plandoc.mjs";

export const meta = {
  usage: "lk plan export <key> [--out <file>]",
  summary: "Write a plan document from a plan in the store",
  mode: "read",
  options: { out: { type: "string" } },
};

export function run(ctx) {
  const [key, ...extra] = ctx.positionals;
  if (!key || extra.length) throw new UsageError("usage: lk plan export <key> [--out <file>]");
  const text = exportDoc(ctx.state, key);
  if (ctx.values.out !== undefined) {
    fs.writeFileSync(ctx.values.out, text);
    return { text: `wrote ${ctx.values.out}`, json: { key, out: ctx.values.out } };
  }
  return { text: text.trimEnd(), json: { key, document: text } };
}
