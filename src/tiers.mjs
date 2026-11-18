import { asList } from "./items.mjs";
import { Refused } from "./errors.mjs";

export const DEFAULT_TIERS = ["fast", "standard", "deep"];
export const DEFAULT_EFFORTS = ["low", "medium", "high"];

export const agentOf = (config) => config.agent ?? { tiers: DEFAULT_TIERS, efforts: DEFAULT_EFFORTS, models: {}, rules: null, configured: false };

const LEGACY = /^\[\s*([^\s\]@]+)\s*@\s*([^\s\]]+)\s*\]$/;

export function legacyStamp(rec) {
  const m = LEGACY.exec(asList(rec.fm.stamp).join(" "));
  return m ? { role: m[1], effort: m[2] } : null;
}

export function tierRank(config, tier) {
  return agentOf(config).tiers.indexOf(tier);
}

export function resolveModel(config, rec) {
  const { models } = agentOf(config);
  const tier = rec.fm.tier;
  if (tier !== undefined) {
    return models[tier] ? { model: models[tier], why: null } : { model: null, why: `no model for tier ${tier}` };
  }
  const run = config.run?.models ?? {};
  const text = rec.fm.role ?? asList(rec.fm.stamp).join(" ");
  const word = /^[^A-Za-z0-9_-]*([A-Za-z0-9_-]+)/.exec(text)?.[1];
  const model = (word !== undefined && Object.hasOwn(run, word) ? run[word] : (run.default ?? models.default)) ?? null;
  return { model, why: model === null ? `no model for stamp ${asList(rec.fm.stamp).join(" ") || "(none)"} and no default` : null };
}

export function refuseTier(config, rec, tier) {
  if (tier === undefined) return;
  const { tiers } = agentOf(config);
  if (!tiers.includes(tier)) throw new Refused(`--tier ${tier} is not one of ${tiers.join(", ")}`);
  if (rec.fm.tier !== undefined && tierRank(config, rec.fm.tier) > tiers.indexOf(tier)) {
    throw new Refused(`${rec.stem} needs tier ${rec.fm.tier}; this session is tier ${tier}`);
  }
}
