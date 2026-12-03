import crypto from "node:crypto";

const LIMIT = /usage limit|rate limit|limit (will )?reset|overloaded|529|429/i;
const LOST_SESSION = /no conversation found|session .*not found/i;

function lastResult(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return (Array.isArray(parsed) ? parsed.at(-1) : parsed) ?? null;
  } catch {
    return null;
  }
}

function resetTime(text, now) {
  const candidates = [];
  const epoch = /\b(1\d{9})\b/.exec(text);
  if (epoch) candidates.push(Number(epoch[1]) * 1000);
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/.exec(text);
  if (iso) candidates.push(Date.parse(iso[0]));
  const when = candidates.find((c) => Number.isFinite(c) && c > now);
  return when === undefined ? null : new Date(when).toISOString();
}

export const claudeCode = {
  name: "claude-code",
  defaultBin: "claude",
  costUnit: "usd",
  // Sourced before each Bash command, after the shell profile (SPEC 13.5).
  envFile: "CLAUDE_ENV_FILE",

  newSession: () => crypto.randomUUID(),

  command({ bin, session, resume, prompt, model, maxTurns }) {
    return {
      argv: [
        bin,
        "-p",
        prompt,
        "--model",
        model,
        "--max-turns",
        String(maxTurns),
        "--output-format",
        "json",
        "--permission-mode",
        "auto",
        resume ? "--resume" : "--session-id",
        session,
      ],
    };
  },

  classify({ code, stdout, stderr }) {
    const obj = lastResult(stdout);
    const ok = code === 0 && obj?.is_error !== true;
    const errorText = ok ? "" : [obj?.result, obj ? "" : stdout, stderr].filter(Boolean).join("\n");
    const limit = !ok && LIMIT.test(errorText);
    return {
      ok,
      limit,
      turnLimit: obj?.subtype === "error_max_turns",
      lostSession: !ok && LOST_SESSION.test(errorText),
      retryAt: limit ? resetTime(errorText, Date.now()) : null,
      errorText,
      summary: obj?.result ? String(obj.result).slice(0, 2000) : "",
      turns: Number(obj?.num_turns ?? 0) || 0,
      costReported: obj?.total_cost_usd !== undefined || obj?.cost_usd !== undefined,
      cost: Number(obj?.total_cost_usd ?? obj?.cost_usd ?? 0) || 0,
    };
  },
};
