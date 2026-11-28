import { requireFreeLane } from "../lanes.mjs";

export const meta = {
  usage: "lk lane free",
  summary: "Print the first free lane: no claim, a clean tree, no unpushed commits",
  mode: "read",
  options: {},
};

export function run(ctx) {
  const { name, kind, path } = requireFreeLane(ctx);
  return { text: path, json: { name, kind: kind ?? "dev", path } };
}
