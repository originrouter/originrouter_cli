import { basename } from "node:path";

export const tokenFields = [
  "uncachedInputTokens", "cacheReadTokens", "cacheWriteTokens",
  "cacheWrite5mTokens", "cacheWrite1hTokens", "outputTokens", "reasoningTokens",
];

export const usageRanges = [7, 30, 90, 365];
export const validAgentType = (agent) => typeof agent === "string" && /^[a-z0-9_-]{1,32}$/.test(agent);
export const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
export const knownCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function tokens(raw = {}) {
  const result = Object.fromEntries(tokenFields.map((key) => [key, count(raw[key])]));
  for (const key of ["cacheWrite5mTokens", "cacheWrite1hTokens"]) {
    result[key] = Math.min(result[key], result.cacheWriteTokens);
  }
  result.reasoningTokens = Math.min(result.reasoningTokens, result.outputTokens);
  result.totalTokens = totalInput(result) + result.outputTokens;
  return result;
}

export function totalInput(value) {
  return value.uncachedInputTokens + value.cacheReadTokens + value.cacheWriteTokens;
}

export function sumTokens(rows) {
  const sum = tokens();
  for (const row of rows) {
    for (const key of tokenFields) sum[key] += row[key] || 0;
  }
  sum.totalTokens = totalInput(sum) + sum.outputTokens;
  return sum;
}

export function cacheHitRate(value) {
  const input = totalInput(value);
  return input > 0 ? value.cacheReadTokens / input : null;
}

export function normalizedModel(agent, raw) {
  const model = typeof raw === "string" && raw.trim() ? raw.trim() : "unknown";
  if (agent !== "agy") return model;
  return model
    .replace(/-(?:none|minimal|low|medium|high|xhigh|max)$/i, "")
    .replace(/^gemini-pro-orchestrator$/i, "gemini-4-carbon")
    .replace(/^gemini-pro-orchestrator-(carbon|neon|argon)$/i, (_, variant) => `gemini-4-${variant.toLowerCase()}`);
}

const dayFormatters = new Map();
export function dateKey(date, timeZone) {
  if (!dayFormatters.has(timeZone)) {
    dayFormatters.set(timeZone, new Intl.DateTimeFormat("en", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    }));
  }
  const parts = Object.fromEntries(dayFormatters.get(timeZone).formatToParts(date).map(({type, value}) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function calendarDays(today, days) {
  const end = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) =>
    new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

export function isoTime(value) {
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function workspaceName(path) {
  return basename(path.replaceAll("\\", "/"));
}

export function usageQuery({ days = 30, agent = "all", origin = "all" } = {}) {
  const rangeDays = Number(days);
  if (!usageRanges.includes(rangeDays) || !validAgentType(agent) ||
      !["all", "originrouter", "native"].includes(origin)) {
    throw Object.assign(new Error("invalid_usage_filter"), { statusCode: 400 });
  }
  return { days: rangeDays, agent, origin };
}

// Runtime producers already express their input as the cache-inclusive input
// total. Preserve their existing keys for the configured-pricing consumer.
export function usageEventTokens(event) {
  const raw = event?.tokenUsage;
  if (!raw || !Number.isFinite(raw.inputTokens) && !Number.isFinite(raw.uncachedInputTokens)) return null;
  const cacheReadTokens = raw.cacheReadTokens ?? raw.cacheReadInputTokens ?? 0;
  const cacheWriteTokens = raw.cacheWriteTokens ?? raw.cacheWriteInputTokens ?? 0;
  return {
    ...raw,
    ...tokens({
      uncachedInputTokens: raw.uncachedInputTokens ?? raw.inputTokens - cacheReadTokens - cacheWriteTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheWrite5mTokens: raw.cacheWrite5mTokens ?? raw.cacheWrite5mInputTokens,
      cacheWrite1hTokens: raw.cacheWrite1hTokens ?? raw.cacheWrite1hInputTokens,
      outputTokens: raw.outputTokens,
      reasoningTokens: raw.reasoningTokens,
    }),
  };
}
