import path from "node:path";
import { checkoutOf } from "../config.mjs";
import { UsageError } from "../errors.mjs";
import { migrationsModel } from "../migrations.mjs";

export const meta = {
  usage: "lk migrations list [--all]",
  summary: "The migration chains of this checkout: per chain its ledgers and the units that are kept, new (on no protected ref) or colliding (a new file under a protected key); --all every unit",
  mode: "read",
  options: { all: { type: "boolean" } },
};

function marks(u) {
  return [u.new ? "new" : "protected", ...(u.collides ? ["collides"] : []), ...(u.kept ? ["kept"] : [])].join(" ");
}

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${meta.usage}`);
  const cwd = checkoutOf(ctx.project);
  if (!cwd) throw new UsageError("lk migrations list reads the chains of a checkout, and this workspace has no main checkout: run it inside a lane");
  const model = migrationsModel(ctx.project, cwd, ctx.lane?.name ?? null);
  const lines = [`protected: ${model.refs.join(", ") || "none"}`];
  for (const c of model.chains) {
    const rel = (f) => path.posix.relative(c.dir, f);
    const count = (pick) => c.units.filter(pick).length;
    const lastProtected = c.units.findLast((u) => u.protected);
    lines.push(
      "",
      `${c.name}  ${c.dir}${c.group ? `  group ${c.group}` : ""}`,
      `  ${c.units.length} unit${c.units.length === 1 ? "" : "s"}: ${count((u) => u.protected)} protected, ${count((u) => u.kept)} kept, ${count((u) => u.new)} new, ${count((u) => u.collides)} colliding${lastProtected ? `; last protected ${lastProtected.key}` : ""}`,
    );
    if (c.ledgers.length) lines.push(`  ledgers: ${c.ledgers.map(rel).join(", ")}`);
    for (const u of c.units) {
      if (ctx.values.all || u.new || u.kept || u.collides) lines.push(`  ${u.key}  ${marks(u)}  ${u.files.map(rel).join(", ")}${u.collides ? `  (new: ${u.newFiles.map(rel).join(", ")})` : ""}`);
    }
  }
  if (model.chains.length === 0) lines.push("", "no chains");
  for (const w of model.warnings) lines.push(`warning: ${w}`);
  return { text: lines.join("\n"), json: model };
}
