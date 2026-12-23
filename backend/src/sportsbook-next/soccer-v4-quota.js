import { randomUUID } from "node:crypto";
import { waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function nextSoccerPollDelayMs(result, pollIntervalMs) {
  if (result?.pagination?.complete === false) return 0;
  return Number.isFinite(result?.cacheTtlMs)
    ? Math.max(pollIntervalMs, result.cacheTtlMs)
    : pollIntervalMs;
}
const CALLS_KEY = "sportsbook:soccer-v4:quota:calls:v1";
const BASELINE_KEY = "sportsbook:soccer-v4:quota:baseline:v1";
const RESERVE_SCRIPT = [
"local now = tonumber(ARGV[2])",
"local cutoff = tonumber(ARGV[1])",
"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
"local baselineCount = redis.call('HGET', KEYS[2], 'count')",
"local baselineAt = redis.call('HGET', KEYS[2], 'captured_at')",
"if not baselineCount then",
"  redis.call('HSET', KEYS[2], 'count', ARGV[3], 'captured_at', now)",
"  baselineCount = ARGV[3]",
"elseif tonumber(baselineAt) < cutoff then",
"  redis.call('HSET', KEYS[2], 'count', 0, 'captured_at', now)",
"  baselineCount = 0",
"end",
"local used = tonumber(baselineCount) + redis.call('ZCARD', KEYS[1])",
"local limit = tonumber(ARGV[4])",
"local purpose = ARGV[6]",
"local reserved = tonumber(ARGV[7])",
"if used >= limit then return {0, used, limit} end",
"if (purpose == 'schedule_sync' or purpose == 'historical_bulk') and used >= limit - reserved then return {0, used, limit} end",
"redis.call('ZADD', KEYS[1], now, ARGV[5])",
"redis.call('EXPIRE', KEYS[1], 2678400)",
"return {1, used + 1, limit}"
].join("\n");

const USAGE_SCRIPT = [
"local now = tonumber(ARGV[1])",
"local cutoff = now - tonumber(ARGV[2])",
"local baselineCount = tonumber(redis.call('HGET', KEYS[2], 'count') or ARGV[3])",
"local baselineAt = tonumber(redis.call('HGET', KEYS[2], 'captured_at') or now)",
"if baselineAt < cutoff then baselineCount = 0 end",
"local rolling = redis.call('ZCOUNT', KEYS[1], cutoff, '+inf')",
"return {baselineCount + rolling}"
].join("\n");

export async function getSoccerV4QuotaUsage(redis, config, now = Date.now()) {
  const result = await redis.eval(USAGE_SCRIPT, {
    keys: [CALLS_KEY, BASELINE_KEY],
    arguments: [String(now), String(WINDOW_MS), String(config.initialCallsUsed30Days)]
  });
  if (!Array.isArray(result) || result.length < 1) {
    throw new Error("SOCCER_V4_QUOTA_USAGE_UNAVAILABLE");
  }
  const used = Number(result[0]);
  if (!Number.isSafeInteger(used) || used < 0) throw new Error("SOCCER_V4_QUOTA_USAGE_INVALID");
  return {
    used,
    limit: config.maxCallsPer30Days,
    remaining: Math.max(0, config.maxCallsPer30Days - used)
  };
}

export async function reserveSoccerV4Call(redis, config, now = Date.now(), { purpose, minimumRemaining = 200 } = {}) {
  const purposes = ["critical_live_settlement", "schedule_sync", "historical_bulk"];
  if (!purposes.includes(purpose)) throw new TypeError("SOCCER_V4_QUOTA_PURPOSE_INVALID");
  const configuredReserve = config.resultsReserveCallsPer30Days;
  if (!Number.isSafeInteger(config.maxCallsPer30Days) || config.maxCallsPer30Days < 201 ||
      !Number.isSafeInteger(configuredReserve) || configuredReserve < 200 ||
      configuredReserve >= config.maxCallsPer30Days) {
    throw new TypeError("SOCCER_V4_QUOTA_CONFIG_INVALID");
  }
  if (purpose === "historical_bulk" &&
      (!Number.isSafeInteger(minimumRemaining) || minimumRemaining < 200 ||
       minimumRemaining >= config.maxCallsPer30Days)) {
    throw new TypeError("SOCCER_V4_HISTORICAL_QUOTA_FLOOR_INVALID");
  }
  const protectedReserve = purpose === "historical_bulk"
    ? Math.max(configuredReserve, minimumRemaining)
    : configuredReserve;
  if (protectedReserve >= config.maxCallsPer30Days) {
    throw new TypeError("SOCCER_V4_QUOTA_CONFIG_INVALID");
  }
  const result = await redis.eval(RESERVE_SCRIPT, {
    keys: [CALLS_KEY, BASELINE_KEY],
    arguments: [String(now - WINDOW_MS), String(now), String(config.initialCallsUsed30Days), String(config.maxCallsPer30Days), randomUUID(), purpose, String(protectedReserve)]
  });
  const [allowed, used, limit] = Array.isArray(result) ? result.map(Number) : [0, config.initialCallsUsed30Days, config.maxCallsPer30Days];
  if (allowed === 1) return { used, limit };
  const error = new Error("SOCCER_V4_30_DAY_QUOTA_EXHAUSTED");
  error.code = error.message;
  error.quotaScope = "30_days";
  error.quotaUsed = used;
  error.quotaLimit = limit;
  error.quotaPurpose = purpose;
  throw error;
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

export const __soccerQuota = { CALLS_KEY, BASELINE_KEY, RESERVE_SCRIPT, USAGE_SCRIPT, WINDOW_MS };
