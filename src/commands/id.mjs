import { randomUUID } from "node:crypto";
import { UsageError } from "../errors.mjs";
import { allocate, countersText } from "../items.mjs";

export const meta = {
  usage: "lk id <PREFIX> [-n N]",
  summary: "Allocate N ids for a prefix",
  mode: "write",
  options: { n: { type: "string", short: "n" } },
};

export function run(ctx) {
  const [prefix, ...extra] = ctx.positionals;
  if (!prefix || extra.length || !/^[A-Z][A-Z0-9]*$/.test(prefix)) throw new UsageError("usage: lk id <PREFIX> [-n N]");
  const count = ctx.values.n === undefined ? 1 : Number(ctx.values.n);
  if (!Number.isInteger(count) || count < 1) throw new UsageError("-n must be a positive integer");
  const ids = ctx.store.write((state) => {
    const { ids, counters } = allocate(state, prefix, count);
    return {
      writes: { "counters.json": countersText(counters) },
      message: `id(${ids[0]}): allocated ${count} ${randomUUID().slice(0, 8)}`,
      result: ids,
    };
  });
  return { text: ids.join("\n"), json: { ids } };
}
