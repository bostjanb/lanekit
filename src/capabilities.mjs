import { asList } from "./items.mjs";

export { NEED } from "./items.mjs";

export const needsOf = (rec) => asList(rec.fm.needs);

// The needs of the task that the profile does not provide. A machine without a profile
// provides nothing.
export function unmetNeeds(profile, rec) {
  const provides = profile?.provides ?? [];
  return needsOf(rec).filter((n) => !provides.includes(n));
}

export function needsRefusal(profile, rec) {
  const unmet = unmetNeeds(profile, rec);
  if (unmet.length === 0) return null;
  return `needs ${unmet.join(", ")}, which this machine's profile does not provide${profile ? "" : " (it has no profile)"}`;
}
