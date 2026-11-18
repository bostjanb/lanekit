import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { parse } from "../frontmatter.mjs";
import { readStored } from "../result.mjs";

export const meta = {
  usage: "lk show <id>",
  summary: "Print an item file",
  mode: "read",
  lenient: true,
  options: {},
};

export function run(ctx) {
  const [id] = ctx.positionals;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new UsageError("usage: lk show <id>");
  const file = ["items", "plans"].map((d) => path.join(ctx.store.dir, d, `${id}.md`)).find((f) => fs.existsSync(f));
  if (!file) throw new UsageError(`unknown id ${id}`);
  const text = fs.readFileSync(file, "utf8");
  let json = { id, text };
  try {
    const { fm, body } = parse(text, file);
    json = { id, frontmatter: fm, body, result: readStored(body) };
  } catch {}
  return { text: text.replace(/\n$/, ""), json };
}
