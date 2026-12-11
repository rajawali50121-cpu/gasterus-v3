import { randomUUID } from "node:crypto";
import { waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const ALL_KEY = "sportsbook:regular-v1:quota:v1";
const BASELINE_KEY = "sportsbook:regular-v1:quota-baseline:v1";
const WORKER_KEY = "sportsbook:regular-v1:quota-worker:v1";
const BET_KEY = "sportsbook:regular-v1:quota-bet:v1";

const RESERVE_SCRIPT = [
"local now = tonumber(ARGV[1])",
"local cutoff = tonumber(ARGV[2])",
"local baselineCount = redis.call('HGET', KEYS[2], 'count')",
"local baselineAt = redis.call('HGET', KEYS[2], 'captured_at')",
"if not baselineCount then redis.call('HSET', KEYS[2], 'count', ARGV[3], 'captured_at', now); baselineCount = ARGV[3]",
"elseif tonumber(baselineAt) < cutoff then redis.call('HSET', KEYS[2], 'count', 0, 'captured_at', now); baselineCount = 0 end",
"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', cutoff)",
"local providerUsed = tonumber(baselineCount) + redis.call('ZCARD', KEYS[1])",
"local managedUsed = redis.call('ZCARD', KEYS[1])",
"local workerUsed = redis.call('ZCARD', KEYS[3])",
"local betUsed = redis.call('ZCARD', KEYS[4])",
"local providerLimit = tonumber(ARGV[4])",
"local managedLimit = tonumber(ARGV[5])",
"local betLimit = tonumber(ARGV[6])",
"local purpose = ARGV[7]",
"if providerUsed >= providerLimit then return {0, providerUsed, managedUsed, workerUsed, betUsed} end",
"if managedUsed >= managedLimit then return {3, providerUsed, managedUsed, workerUsed, betUsed} end",
"if purpose == 'bet' and (betLimit < 1 or betUsed >= betLimit) then return {2, providerUsed, managedUsed, workerUsed, betUsed} end",
"if purpose ~= 'bet' and workerUsed >= tonumber(ARGV[8]) then return {4, providerUsed, managedUsed, workerUsed, betUsed} end",
"redis.call('ZADD', KEYS[1], now, ARGV[9])",
"if purpose == 'bet' then redis.call('ZADD', KEYS[4], now, ARGV[9]) else redis.call('ZADD', KEYS[3], now, ARGV[8]) end",
"redis.call('EXPIRE', KEYS[1], 2678400)",
"redis.call('EXPIRE', KEYS[3], 2678400)",
"redis.call('EXPIRE', KEYS[4], 2678400)",
"return {1, providerUsed + 1, managedUsed + 1, workerUsed + (purpose == 'bet' and 0 or 1), betUsed + (purpose == 'bet' and 1 or 0)}"
].join("\n");

const USAGE_SCRIPT = [
"local now = tonumber(ARGV[1])",
"local cutoff = now - tonumber(ARGV[2])",
"local baselineCount = redis.call('HGET', KEYS[2], 'count')",
"local baselineAt = redis.call('HGET', KEYS[2], 'captured_at')",
"if not baselineCount then",
"  redis.call('HSET', KEYS[2], 'count', ARGV[3], 'captured_at', now)",
"  baselineCount = ARGV[3]",
"elseif tonumber(baselineAt) < cutoff then",
"  redis.call('HSET', KEYS[2], 'count', 0, 'captured_at', now)",
"  baselineCount = 0",
"end",
"baselineCount = tonumber(baselineCount)",
"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', cutoff)",
"local providerUsed = baselineCount + redis.call('ZCARD', KEYS[1])",
"local managedUsed = redis.call('ZCARD', KEYS[1])",
"local workerUsed = redis.call('ZCARD', KEYS[3])",
"local betUsed = redis.call('ZCARD', KEYS[4])",
"return {providerUsed, managedUsed, workerUsed, betUsed}"
].join("\n");

export async function reserveRegularV1Call(redis, config, now = Date.now(), { purpose = "worker" } = {}) {
  const result = await redis.eval(RESERVE_SCRIPT, {
    keys:[ALL_KEY,BASELINE_KEY,WORKER_KEY,BET_KEY],
    arguments:[
      String(now),String(now-WINDOW_MS),String(config.initialCallsUsed30Days),
      String(config.providerQuotaPer30Days),String(config.managedBudgetPer30Days),
      String(config.betRevalidationCallsPer30Days),purpose,String(config.workerCallsLimitPer30Days),randomUUID()
    ]
  });
  const values = Array.isArray(result) ? result.map(Number) : [Number(result),0,0,0,0];
  const [allowed,providerUsed,managedUsed,workerUsed,betUsed] = values;
  if (allowed === 1) return;
  const error = new Error(allowed === 2
    ? "REGULAR_V1_BET_REVALIDATION_QUOTA_EXHAUSTED"
    : "REGULAR_V1_30_DAY_QUOTA_EXHAUSTED");
  error.code = error.message;
  error.quotaScope = allowed === 0 ? "provider_30_days"
    : allowed === 2 ? "bet_revalidation_30_days"
      : allowed === 4 ? "worker_internal_30_days" : "managed_internal_30_days";
  error.quotaUsed = allowed === 0 ? providerUsed
    : allowed === 2 ? betUsed
      : allowed === 4 ? workerUsed : managedUsed;
  error.quotaLimit = allowed === 0 ? config.providerQuotaPer30Days
    : allowed === 2 ? config.betRevalidationCallsPer30Days
      : allowed === 4 ? config.workerCallsLimitPer30Days : config.managedBudgetPer30Days;
  error.workerUsed = workerUsed;
  throw error;
}

export async function getRegularV1QuotaUsage(redis, config, now = Date.now()) {
  const result = await redis.eval(USAGE_SCRIPT, {
    keys:[ALL_KEY,BASELINE_KEY,WORKER_KEY,BET_KEY],
    arguments:[String(now),String(WINDOW_MS),String(config.initialCallsUsed30Days)]
  });
  if (!Array.isArray(result) || result.length < 4) throw new Error("REGULAR_V1_QUOTA_USAGE_UNAVAILABLE");
  const [used,managedUsed,workerUsed,betUsed] = result.map(Number);
  if (![used,managedUsed,workerUsed,betUsed].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("REGULAR_V1_QUOTA_USAGE_INVALID");
  }
  const workerLimit = config.workerCallsLimitPer30Days;
  return {
    used, remaining:Math.max(0,config.providerQuotaPer30Days-used), limit:config.providerQuotaPer30Days,
    managedUsed, managedRemaining:Math.max(0,config.managedBudgetPer30Days-managedUsed),
    managedLimit:config.managedBudgetPer30Days,
    workerUsed, workerRemaining:Math.max(0,workerLimit-workerUsed), workerLimit,
    betUsed, betRemaining:Math.max(0,config.betRevalidationCallsPer30Days-betUsed),
    betLimit:config.betRevalidationCallsPer30Days
  };
}

export async function waitForRegularV1Request(redis) {
  return waitForSportradarRequestSlot(redis);
}

export async function applyRegularV1RateLimitCooldown(redis, retryAfter) {
  return applySportradarRateLimitCooldown(redis,retryAfter);
}

export const __regularV1Quota = { ALL_KEY,BASELINE_KEY,WORKER_KEY,BET_KEY,RESERVE_SCRIPT,USAGE_SCRIPT,WINDOW_MS };
