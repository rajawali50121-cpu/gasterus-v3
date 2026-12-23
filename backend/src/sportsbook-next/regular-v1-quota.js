import { randomUUID } from "node:crypto";
import { waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const ALL_KEY = "sportsbook:regular-v1:quota:v1";
const BASELINE_KEY = "sportsbook:regular-v1:quota-baseline:v1";
const WORKER_KEY = "sportsbook:regular-v1:quota-worker:v1";

// Persist provider, managed, and worker usage baselines together so a fresh durable Redis volume can restore all three independent 30-day budgets.

const RESERVE_SCRIPT = [
"local now = tonumber(ARGV[1])",
"local cutoff = tonumber(ARGV[2])",
"local baselineCount = redis.call('HGET', KEYS[2], 'count')",
"local baselineAt = redis.call('HGET', KEYS[2], 'captured_at')",
"local managedBaseline = redis.call('HGET', KEYS[2], 'managed_count')",
"local workerBaseline = redis.call('HGET', KEYS[2], 'worker_count')",
"if not baselineCount then",
"  redis.call('HSET', KEYS[2], 'count', ARGV[3], 'managed_count', ARGV[8], 'worker_count', ARGV[9], 'captured_at', now)",
"  baselineCount = ARGV[3]",
"  managedBaseline = ARGV[8]",
"  workerBaseline = ARGV[9]",
"elseif tonumber(baselineAt) < cutoff then",
"  redis.call('HSET', KEYS[2], 'count', 0, 'managed_count', 0, 'worker_count', 0, 'captured_at', now)",
"  baselineCount = 0",
"  managedBaseline = 0",
"  workerBaseline = 0",
"else",
"  if not managedBaseline then redis.call('HSET', KEYS[2], 'managed_count', ARGV[8]); managedBaseline = ARGV[8] end",
"  if not workerBaseline then redis.call('HSET', KEYS[2], 'worker_count', ARGV[9]); workerBaseline = ARGV[9] end",
"end",
"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cutoff)",
"local providerUsed = tonumber(baselineCount) + redis.call('ZCARD', KEYS[1])",
"local managedUsed = tonumber(managedBaseline) + redis.call('ZCARD', KEYS[1])",
"local workerUsed = tonumber(workerBaseline) + redis.call('ZCARD', KEYS[3])",
"local providerLimit = tonumber(ARGV[4])",
"local managedLimit = tonumber(ARGV[5])",
"local workerLimit = tonumber(ARGV[6])",
"if providerUsed >= providerLimit then return {0, providerUsed, managedUsed, workerUsed} end",
"if managedUsed >= managedLimit then return {3, providerUsed, managedUsed, workerUsed} end",
"if workerUsed >= workerLimit then return {4, providerUsed, managedUsed, workerUsed} end",
"redis.call('ZADD', KEYS[1], now, ARGV[7])",
"redis.call('ZADD', KEYS[3], now, ARGV[7])",
"redis.call('EXPIRE', KEYS[1], 2678400)",
"redis.call('EXPIRE', KEYS[3], 2678400)",
"return {1, providerUsed + 1, managedUsed + 1, workerUsed + 1}"
].join("\n");

const USAGE_SCRIPT = [
"local now = tonumber(ARGV[1])",
"local cutoff = now - tonumber(ARGV[2])",
"local baselineCount = redis.call('HGET', KEYS[2], 'count')",
"local baselineAt = redis.call('HGET', KEYS[2], 'captured_at')",
"local managedBaseline = redis.call('HGET', KEYS[2], 'managed_count')",
"local workerBaseline = redis.call('HGET', KEYS[2], 'worker_count')",
"if not baselineCount then",
"  redis.call('HSET', KEYS[2], 'count', ARGV[3], 'managed_count', ARGV[4], 'worker_count', ARGV[5], 'captured_at', now)",
"  baselineCount = ARGV[3]",
"  managedBaseline = ARGV[4]",
"  workerBaseline = ARGV[5]",
"elseif tonumber(baselineAt) < cutoff then",
"  redis.call('HSET', KEYS[2], 'count', 0, 'managed_count', 0, 'worker_count', 0, 'captured_at', now)",
"  baselineCount = 0",
"  managedBaseline = 0",
"  workerBaseline = 0",
"else",
"  if not managedBaseline then redis.call('HSET', KEYS[2], 'managed_count', ARGV[4]); managedBaseline = ARGV[4] end",
"  if not workerBaseline then redis.call('HSET', KEYS[2], 'worker_count', ARGV[5]); workerBaseline = ARGV[5] end",
"end",
"baselineCount = tonumber(baselineCount)",
"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
"redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cutoff)",
"local providerUsed = baselineCount + redis.call('ZCARD', KEYS[1])",
"local managedUsed = tonumber(managedBaseline) + redis.call('ZCARD', KEYS[1])",
"local workerUsed = tonumber(workerBaseline) + redis.call('ZCARD', KEYS[3])",
"return {providerUsed, managedUsed, workerUsed}"
].join("\n");

export async function reserveRegularV1Call(redis, config, now = Date.now()) {
  const result = await redis.eval(RESERVE_SCRIPT, {
    keys:[ALL_KEY,BASELINE_KEY,WORKER_KEY],
    arguments:[
      String(now),String(now-WINDOW_MS),String(config.initialCallsUsed30Days),
      String(config.providerQuotaPer30Days),String(config.managedBudgetPer30Days),
      String(config.workerCallsLimitPer30Days),randomUUID(),
      String(config.initialManagedCallsUsed30Days),String(config.initialWorkerCallsUsed30Days)
    ]
  });
  const values = Array.isArray(result) ? result.map(Number) : [Number(result),0,0,0];
  const [allowed,providerUsed,managedUsed,workerUsed] = values;
  if (allowed === 1) return;
  const error = new Error("REGULAR_V1_30_DAY_QUOTA_EXHAUSTED");
  error.code = error.message;
  error.quotaScope = allowed === 0 ? "provider_30_days"
    : allowed === 4 ? "worker_internal_30_days" : "managed_internal_30_days";
  error.quotaUsed = allowed === 0 ? providerUsed : allowed === 4 ? workerUsed : managedUsed;
  error.quotaLimit = allowed === 0 ? config.providerQuotaPer30Days
    : allowed === 4 ? config.workerCallsLimitPer30Days : config.managedBudgetPer30Days;
  error.workerUsed = workerUsed;
  throw error;
}

export async function getRegularV1QuotaUsage(redis, config, now = Date.now()) {
  const result = await redis.eval(USAGE_SCRIPT, {
    keys:[ALL_KEY,BASELINE_KEY,WORKER_KEY],
    arguments:[String(now),String(WINDOW_MS),String(config.initialCallsUsed30Days),String(config.initialManagedCallsUsed30Days),String(config.initialWorkerCallsUsed30Days)]
  });
  if (!Array.isArray(result) || result.length < 3) throw new Error("REGULAR_V1_QUOTA_USAGE_UNAVAILABLE");
  const [used,managedUsed,workerUsed] = result.map(Number);
  if (![used,managedUsed,workerUsed].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("REGULAR_V1_QUOTA_USAGE_INVALID");
  }
  const workerLimit = config.workerCallsLimitPer30Days;
  return {
    used, remaining:Math.max(0,config.providerQuotaPer30Days-used), limit:config.providerQuotaPer30Days,
    managedUsed, managedRemaining:Math.max(0,config.managedBudgetPer30Days-managedUsed),
    managedLimit:config.managedBudgetPer30Days,
    workerUsed, workerRemaining:Math.max(0,workerLimit-workerUsed), workerLimit
  };
}

export async function waitForRegularV1Request(redis, options) {
  return waitForSportradarRequestSlot(redis, options);
}

export async function applyRegularV1RateLimitCooldown(redis, retryAfter) {
  return applySportradarRateLimitCooldown(redis,retryAfter);
}

export const __regularV1Quota = { ALL_KEY,BASELINE_KEY,WORKER_KEY,RESERVE_SCRIPT,USAGE_SCRIPT,WINDOW_MS };
