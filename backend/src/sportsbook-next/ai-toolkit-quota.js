import { randomUUID } from "node:crypto";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 900;
const CALLS_KEY = "sportradar:ai-toolkit:quota:calls:v1";

const RESERVE_SCRIPT = `
local now = tonumber(ARGV[1])
local cutoff = now - tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local used = redis.call('ZCARD', KEYS[1])
if used >= limit then
  return {0, used, limit}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('EXPIRE', KEYS[1], 2678400)
return {1, used + 1, limit}
`;

export function loadAiToolkitQuotaLimit(env = process.env) {
  const raw = env.SPORTRADAR_AI_TOOLKIT_MAX_CALLS_PER_30_DAYS ?? DEFAULT_LIMIT;
  const limit = Number(raw);
  // Dashboard entitlement is 1,000 calls per rolling 30 days. GASTERUS
  // defaults to 900, retaining a 100-call cushion for non-GASTERUS usage.
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_LIMIT) {
    const error = new Error("SPORTRADAR_AI_TOOLKIT_MAX_CALLS_PER_30_DAYS must be between 1 and 900");
    error.code = "SPORTRADAR_AI_TOOLKIT_QUOTA_CONFIG_INVALID";
    error.status = 500;
    throw error;
  }
  return limit;
}

export async function reserveAiToolkitCall(redis, {
  now = Date.now(),
  limit = DEFAULT_LIMIT
} = {}) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_LIMIT) {
    const error = new Error("AI Toolkit quota reservation parameters are invalid");
    error.code = "SPORTRADAR_AI_TOOLKIT_QUOTA_CONFIG_INVALID";
    error.status = 500;
    throw error;
  }
  const result = await redis.eval(RESERVE_SCRIPT, {
    keys: [CALLS_KEY],
    arguments: [String(now), String(WINDOW_MS), String(limit), randomUUID()]
  });
  const values = Array.isArray(result) ? result.map(Number) : [Number(result), 0, limit];
  const [allowed, used, quotaLimit] = values;
  if (allowed !== 1) {
    const error = new Error("GASTERUS AI Toolkit internal rolling-30-day budget is exhausted");
    error.code = "SPORTRADAR_AI_TOOLKIT_QUOTA_EXHAUSTED";
    error.status = 429;
    error.quotaUsed = used;
    error.quotaLimit = quotaLimit;
    throw error;
  }
  return {
    used,
    limit: quotaLimit,
    remaining: Math.max(0, quotaLimit - used),
    window: "rolling_30_days",
    source: "gasterus_redis_reservation"
  };
}

export const __aiToolkitQuota = { WINDOW_MS, DEFAULT_LIMIT, CALLS_KEY, RESERVE_SCRIPT };
