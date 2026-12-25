import { waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";

const USAGE_CACHE_KEY = "sportradar:quota-ledger:sportradar:soccer-v4:provider:usage";

export function nextSoccerPollDelayMs(result, pollIntervalMs) {
  if (result?.pagination?.complete === false) return 0;
  return Number.isFinite(result?.cacheTtlMs)
    ? Math.max(pollIntervalMs, result.cacheTtlMs)
    : pollIntervalMs;
}

// Redis is a disposable PostgreSQL-derived cache. An empty cache is unavailable,
// never a reason to seed or reset usage from environment variables.
export async function getSoccerV4QuotaUsage(redis, config) {
  const raw = await redis.get(USAGE_CACHE_KEY);
  if (!raw) throw new Error("SOCCER_V4_QUOTA_CACHE_UNAVAILABLE");
  let cached;
  try { cached = JSON.parse(raw); } catch { throw new Error("SOCCER_V4_QUOTA_CACHE_INVALID"); }
  const used = Number(cached?.usedCalls);
  const limit = Number(cached?.quotaLimit);
  if (cached?.source !== "postgresql" || !Number.isSafeInteger(used) ||
      !Number.isSafeInteger(limit) || used < 0 || limit < 1 ||
      limit !== config.maxCallsPer30Days) {
    throw new Error("SOCCER_V4_QUOTA_CACHE_INVALID");
  }
  return { used, limit, remaining: Math.max(0, limit - used) };
}

export async function waitForSoccerV4RequestSlot(redis, options) {
  return waitForSportradarRequestSlot(redis, options);
}

export async function applySoccerV4RateLimitCooldown(redis, retryAfter) {
  return applySportradarRateLimitCooldown(redis, retryAfter);
}

export function selectSoccerV4DueDate(dates, lastPolls, now = Date.now(), todayUtc = new Date(now).toISOString().slice(0, 10)) {
  if (!Array.isArray(dates) || !lastPolls || typeof lastPolls !== "object") {
    throw new TypeError("SOCCER_V4_DATE_SELECTION_INVALID");
  }
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  return dates.map(date => {
    const lastPoll = Number(lastPolls[date] || 0);
    const interval = date === todayUtc ? HOUR_MS : DAY_MS;
    return { date, dueAt: lastPoll > 0 ? lastPoll + interval : 0, priority: lastPoll > 0 ? (date === todayUtc ? 1 : 0) : (date === todayUtc ? 0 : 1) };
  }).filter(item => item.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt || a.priority - b.priority || a.date.localeCompare(b.date))[0]?.date ?? null;
}

export const __soccerQuota = { USAGE_CACHE_KEY };
