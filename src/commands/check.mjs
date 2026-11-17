import { findDefects } from "../items.mjs";

export const meta = {
  usage: "lk check",
  summary: "Validate the whole store",
  mode: "read",
  lenient: true,
  options: {},
};

export function run(ctx) {
  const defects = findDefects(ctx.state).map((d) => d.msg);
  return {
    text: defects.length ? `${defects.join("\n")}\n${defects.length} defect(s)` : "ok",
    json: { ok: defects.length === 0, defects },
    exit: defects.length ? 1 : 0,
  };
}
