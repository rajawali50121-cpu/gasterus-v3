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

// Routine fixture/timeline calls must stop above the protected results floor.
export function canRunRoutineSoccerSync(usage, calls = 1) {
  if (!Number.isSafeInteger(calls) || calls < 1) return false;
  return usage?.bootstrapped === true && Number.isSafeInteger(usage.routineRemaining) &&
    usage.routineRemaining >= calls;
}

// Deterministic 30-day budget model. Results run first; fixture and timeline
// traffic is routine and can never cross the results safety floor.
export function simulateSoccerV4Quota30Days({
  quotaLimit, safetyFloor, baselineCalls = 0,
  dailyResultCalls = 0, dailyFixtureCalls = 0, dailyTimelineCalls = 0, days = 30
}) {
  const values = [quotaLimit, safetyFloor, baselineCalls, dailyResultCalls,
    dailyFixtureCalls, dailyTimelineCalls, days];
  if (values.some(value => !Number.isSafeInteger(value) || value < 0) ||
      quotaLimit < 1 || safetyFloor > quotaLimit || baselineCalls > quotaLimit ||
      days !== 30) {
    throw new TypeError("SOCCER_V4_30_DAY_SIMULATION_INPUT_INVALID");
  }
  let used = baselineCalls, resultCallsServed = 0, fixtureCallsServed = 0;
  let timelineCallsServed = 0, resultCallsBlocked = 0, routineCallsBlocked = 0;
  const daily = [];
  for (let day = 1; day <= days; day += 1) {
    const resultDemand = dailyResultCalls;
    const resultServed = Math.min(resultDemand, Math.max(0, quotaLimit - used));
    used += resultServed;
    const routineCeiling = quotaLimit - safetyFloor;
    const routineDemand = dailyFixtureCalls + dailyTimelineCalls;
    const routineServed = Math.min(routineDemand, Math.max(0, routineCeiling - used));
    // Match the fixture worker's actual cycle order: live timeline first.
    const timelineServed = Math.min(dailyTimelineCalls, routineServed);
    const fixtureServed = Math.min(dailyFixtureCalls, routineServed - timelineServed);
    used += routineServed;
    resultCallsServed += resultServed;
    fixtureCallsServed += fixtureServed;
    timelineCallsServed += timelineServed;
    resultCallsBlocked += resultDemand - resultServed;
    routineCallsBlocked += routineDemand - routineServed;
    daily.push({ day, usedCalls: used, resultCallsServed: resultServed,
      fixtureCallsServed: fixtureServed, timelineCallsServed: timelineServed,
      routineCallsBlocked: routineDemand - routineServed,
      remainingCalls: quotaLimit - used,
      routineRemaining: Math.max(0, routineCeiling - used) });
  }
  return {
    days, quotaLimit, safetyFloor, baselineCalls, usedCalls: used,
    remainingCalls: Math.max(0, quotaLimit - used),
    resultCallsServed, fixtureCallsServed, timelineCallsServed,
    resultCallsBlocked, routineCallsBlocked,
    demandMet: resultCallsBlocked === 0 && routineCallsBlocked === 0,
    daily
  };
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
