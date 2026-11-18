import { UsageError } from "../errors.mjs";
import { claudeCode } from "./claude-code.mjs";

export const DEFAULT_AGENT = claudeCode.name;

const ADAPTERS = new Map([[claudeCode.name, claudeCode]]);

export function agentAdapter(name) {
  const adapter = ADAPTERS.get(name);
  if (!adapter) throw new UsageError(`unknown agent "${name}"; known agents: ${[...ADAPTERS.keys()].join(", ")}`);
  return adapter;
}
