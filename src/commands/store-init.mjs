import fs from "node:fs";
import path from "node:path";
import { Refused } from "../errors.mjs";
import { countersText, readGaps } from "../items.mjs";

export const meta = {
  usage: "lk store init",
  summary: "Create the store layout in an empty remote",
  mode: "none",
  options: {},
};

export function run(ctx) {
  const { project, store } = ctx;
  store.ensure();
  const text = store.write(
    () => {
      if (fs.existsSync(path.join(store.dir, "items"))) {
        throw new Refused("store already initialised: items/ exists");
      }
      const counters = { [project.idPrefix]: 0 };
      if (project.gaps) {
        const re = new RegExp(`^${project.gaps.prefix}-(\\d+)$`);
        const numbers = [...readGaps(project).map.keys()].map((id) => Number(re.exec(id)?.[1] ?? 0));
        counters[project.gaps.prefix] = Math.max(0, ...numbers);
      }
      return {
        writes: {
          "items/.gitkeep": "",
          "plans/.gitkeep": "",
          "archive/.gitkeep": "",
          "counters.json": countersText(counters),
        },
        message: `store(init): ${project.project}`,
        result: `initialised store for ${project.project}`,
      };
    },
    { init: true },
  );
  return { text, json: { ok: true } };
}
