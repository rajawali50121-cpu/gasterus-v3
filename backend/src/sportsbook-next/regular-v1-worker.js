import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase as closeSportsbookDatabase, quotaLedgerPool } from "./db.js";
import { query, closeDatabase as closeCoreDatabase } from "../db.js";
import { logger } from "../logger.js";
import { SportradarClient, summarizeRegularV1MarketProbe, summarizeRegularV1DailyScheduleMarketCoverage } from "./sportradar-client.js";
import { loadRegularV1Config } from "./regular-v1-config.js";
import {
  buildRegularV1AggregateSnapshot,
  normalizeRegularV1DailySchedule,
  normalizeRegularV1SportEventMarkets
} from "./regular-v1-normalize.js";
import { persistRegularV1Snapshot, persistRegularV1PartialSnapshot } from "./regular-v1-repository.js";
import {
  getRegularV1QuotaUsage, waitForRegularV1Request, applyRegularV1RateLimitCooldown
} from "./regular-v1-quota.js";
import { createAuthoritativeQuotaLedger } from "./authoritative-quota-ledger.js";
import { createQuotaLedgerHooks, SPORTRADAR_QUOTA_ACCOUNT_KEYS } from "./quota-ledger-client.js";
import { loadRegularV1Baseline } from "./baseline-pricing.js";

const LOCK_KEY = "sportsbook:regular-v1:poll-lock:v5";
const STATUS_KEY = "sportsbook:regular-v1:status:v1";
const HEARTBEAT_KEY = "sportsbook:regular-v1:heartbeat:v1";
const SUCCESS_PREFIX = "sportsbook:regular-v1:last-success:v2:";
const ATTEMPT_PREFIX = "sportsbook:regular-v1:last-attempt:v6:";
const DATE_CACHE_PREFIX = "sportsbook:regular-v1:date:v2:";
const SNAPSHOT_KEY = "sportsbook:regular-v1:ht-snapshot:v1";
const CACHE_TTL_SECONDS = 5 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_FAILURE_BACKOFF_MS = 72 * HOUR_MS;
const MAX_DATE_CACHE_AGE_MS = 78 * HOUR_MS;
const FAILURE_STATE_PREFIX = "sportsbook:regular-v1:failure-state:v10:";
const ONE_SHOT_PREFIX = "sportsbook:regular-v1:one-shot-attempt:v1:";
const shutdown = new AbortController();
let stopping = false;

function utcDate(offset, now = Date.now()) {
  return new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
}

function parseRegularV1FailureState(raw) {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    const consecutiveFailures = Number(state?.consecutiveFailures);
    const nextEligibleAt = Number(state?.nextEligibleAt);
    if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 0 ||
        !Number.isFinite(nextEligibleAt) || nextEligibleAt < 0) return null;
    return { consecutiveFailures, nextEligibleAt };
  } catch {
    return null;
  }
}

async function readRegularV1FailureState(redisClient, date) {
  return parseRegularV1FailureState(await redisClient.get(FAILURE_STATE_PREFIX + date));
}

export function regularV1FailureBackoffMs(consecutiveFailures) {
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 1) {
    throw new TypeError("REGULAR_V1_FAILURE_COUNT_INVALID");
  }
  return Math.min(MAX_FAILURE_BACKOFF_MS, HOUR_MS * (2 ** Math.min(consecutiveFailures - 1, 16)));
}

export async function recordRegularV1Failure(redisClient, date, error, now = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !Number.isFinite(now)) {
    throw new TypeError("REGULAR_V1_FAILURE_STATE_ARGS_INVALID");
  }
  const previous = await readRegularV1FailureState(redisClient, date);
  const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
  const nextEligibleAt = now + regularV1FailureBackoffMs(consecutiveFailures);
  const state = {
    consecutiveFailures,
    nextEligibleAt,
    lastFailureAt: now,
    lastErrorCode: String(error?.code || "REGULAR_V1_SYNC_FAILED").slice(0, 100)
  };
  await redisClient.set(FAILURE_STATE_PREFIX + date, JSON.stringify(state), { EX:CACHE_TTL_SECONDS });
  return state;
}

async function resetRegularV1FailureState(redisClient, date, now = Date.now()) {
  await redisClient.set(FAILURE_STATE_PREFIX + date, JSON.stringify({
    consecutiveFailures:0,
    nextEligibleAt:0,
    lastSuccessAt:now
  }), { EX:CACHE_TTL_SECONDS });
}

export async function shouldRefreshRegularV1Date(
  day, now, lastSuccess, lastAttempt,
  pollIntervalMs = 72 * 60 * 60 * 1000,
  date = null, redisClient = redis
) {
  if (!Number.isSafeInteger(day) || day < 0 || day > 3 ||
      !Number.isFinite(now) || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 1 ||
      (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(date)))) {
    throw new TypeError("REGULAR_V1_REFRESH_SCHEDULE_INVALID");
  }
  const failureState = date ? await readRegularV1FailureState(redisClient, date) : null;
  if (failureState?.consecutiveFailures > 0) {
    return now >= failureState.nextEligibleAt;
  }
  const hasSuccessfulSnapshot = Number.isFinite(lastSuccess) && lastSuccess > 0;
  const hasAttempt = Number.isFinite(lastAttempt) && lastAttempt > 0;
  if (hasAttempt && lastAttempt > now) return false;
  const failedSinceSuccess = hasAttempt && (!hasSuccessfulSnapshot || lastAttempt > lastSuccess);
  // Legacy attempt keys created before persistent failure state get a conservative
  // one-hour cooldown so a deployment/restart cannot immediately repeat a failed call.
  if (failedSinceSuccess) return now - lastAttempt >= HOUR_MS;
  if (!hasSuccessfulSnapshot) return true;
  return now - lastSuccess >= pollIntervalMs;
}

async function getNextRegularV1RetryAt(config, now = Date.now()) {
  let earliest = null;
  for (let day = 0; day <= config.daysAhead; day += 1) {
    const date = utcDate(day, now);
    const state = await readRegularV1FailureState(redis, date);
    if (state?.consecutiveFailures > 0 && state.nextEligibleAt > now &&
        (earliest === null || state.nextEligibleAt < earliest)) {
      earliest = state.nextEligibleAt;
    }
  }
  return earliest;
}

async function readDateCache(date) {
  const raw = await redis.get(DATE_CACHE_PREFIX + date);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value?.complete === true && value.pagination?.complete === true &&
      value.date === date && Array.isArray(value.events) ? value : null;
  } catch {
    return null;
  }
}

export function isRegularV1DateCacheReady(cache, date, now = Date.now()) {
  if (!cache || cache.date !== date || cache.complete !== true ||
      cache.persisted !== true || cache.pagination?.complete !== true ||
      !Array.isArray(cache.events) || !Number.isFinite(now)) return false;
  const fetchedAt = Date.parse(String(cache.fetchedAt || ""));
  return Number.isFinite(fetchedAt) && fetchedAt <= now + 60_000 &&
    now - fetchedAt <= MAX_DATE_CACHE_AGE_MS;
}

async function persistDateCache(date, cache, { recovered = false } = {}) {
  const fetchedAt = new Date(cache.fetchedAt);
  if (!Number.isFinite(fetchedAt.getTime())) throw new Error("REGULAR_V1_DATE_CACHE_TIMESTAMP_INVALID");
  const scope = {
    sportId:"sr:sport:1",
    date,
    ids:cache.events.map(event => event.id)
  };
  const persisted = await persistRegularV1Snapshot(cache.events,cache.fetchedAt,{
    complete:true,scopes:[scope]
  });
  const completeCache = { ...cache, persisted:true };
  await redis.set(DATE_CACHE_PREFIX + date,JSON.stringify(completeCache),{EX:CACHE_TTL_SECONDS});
  await redis.set(SUCCESS_PREFIX + date,String(fetchedAt.getTime()),{EX:CACHE_TTL_SECONDS});
  return {
    date,events:persisted.events,markets:persisted.markets,prices:persisted.prices,
    pages:cache.pagination.pages,recovered
  };
}

async function buildAggregateSnapshot(config, now = Date.now()) {
  const dates = Array.from({ length: config.daysAhead + 1 }, (_, index) => utcDate(index, now));
  const caches = await Promise.all(dates.map(readDateCache));
  const cacheDiagnostics = dates.map((date,index) => {
    const cache = caches[index];
    const fetchedAtMs = Date.parse(String(cache?.fetchedAt || ""));
    return {
      date,
      present: Boolean(cache),
      persisted: cache?.persisted === true,
      complete: cache?.complete === true,
      paginationComplete: cache?.pagination?.complete === true,
      ageMs: Number.isFinite(fetchedAtMs) ? now - fetchedAtMs : null
    };
  });
  let snapshot;
  try {
    snapshot = buildRegularV1AggregateSnapshot({
      sportId: config.sportId,
      daysAhead: config.daysAhead,
      caches: caches.filter(Boolean),
      now
    });
  } catch (error) {
    error.cacheDiagnostics = cacheDiagnostics;
    throw error;
  }
  if(snapshot.complete===true) {
    await redis.set(SNAPSHOT_KEY,JSON.stringify(snapshot),{EX:CACHE_TTL_SECONDS});
  } else {
    logger.warn("Regular v1 aggregate snapshot retained last complete version",{
      pendingDateCount:Array.isArray(snapshot.pendingDates)?snapshot.pendingDates.length:null,
      cacheDiagnostics
    });
  }
  return snapshot;
}

async function fetchDate(config, client, date) {
  let result;
  try {
    result = await client.getAllRegularDailySchedule(config.sportId,date,{
      pageSize:config.pageSize,maxPages:config.maxPagesPerDate
    });
  } catch(error) {
    const partialRows=Array.isArray(error?.partialEvents)?error.partialEvents:[];
    if(partialRows.length){
      const partialFetchedAt=new Date().toISOString();
      try {
        const partialEvents=normalizeRegularV1DailySchedule({
          sport_events:partialRows,
          generated_at:error.partialGeneratedAt??null
        },config.sportId,date,partialFetchedAt);
        if(partialEvents.length){
          const persisted=await persistRegularV1PartialSnapshot(partialEvents,partialFetchedAt);
          logger.warn("Sportradar Regular v1 partial markets persisted without date-scope reconciliation",{
            date,complete:false,partialEventCount:persisted.events,
            marketCount:persisted.markets,priceCount:persisted.prices,
            failedPageOffset:error.partialPageOffset??null,
            originalErrorCode:String(error?.code||"REGULAR_V1_PAGINATION_FAILED").slice(0,100)
          });
        }
      } catch(partialError) {
        logger.warn("Sportradar Regular v1 partial market persistence failed",{
          date,partialEventCount:partialRows.length,
          errorCode:String(partialError?.code||partialError?.message||"PARTIAL_PERSIST_FAILED").slice(0,120)
        });
      }
    }
    throw error;
  }
  if (result.pagination.complete !== true) {
    const error = new Error("REGULAR_V1_DAILY_SCHEDULE_INCOMPLETE");
    error.code = error.message;
    error.pagination = result.pagination;
    throw error;
  }

  const fetchedAt = new Date().toISOString();
  const events = normalizeRegularV1DailySchedule(result.body,config.sportId,date,fetchedAt);
  const cache = {
    date,fetchedAt,generatedAt:result.body.generated_at ?? null,
    complete:true,persisted:false,pagination:result.pagination,events
  };
  await redis.set(DATE_CACHE_PREFIX + date,JSON.stringify(cache),{EX:CACHE_TTL_SECONDS});
  return persistDateCache(date,cache);
}

async function runRegularMarketProbe(config, client) {
  const eventId = config.marketProbeEventId;
  if (!eventId) return { enabled:false };
  if (client.calls.length >= config.maxCallsPerCycle) {
    return { enabled:true, deferred:"cycle_call_cap_reached", eventId };
  }
  const markerKey = "sportsbook:regular-v1:market-probe-once:v7:" + eventId;
  const resultKey = "sportsbook:regular-v1:market-probe-result:v7:" + eventId;
  const claimed = await redis.set(markerKey, JSON.stringify({
    state:"claimed", claimedAt:new Date().toISOString()
  }), { NX:true, EX:30*24*60*60 });
  if (!claimed) return { enabled:true, skipped:"already_attempted", eventId };
  try {
    // This read-only provider request passes through the same Redis-backed
    // 1 QPS limiter and rolling quota reservation as every other Regular v1 call.
    const response = await client.getRegularSportEventMarkets(eventId);
    const summary = summarizeRegularV1MarketProbe(response.body,eventId);
    let dailyScheduleCoverage = { state:"skipped", reason:"event_schedule_missing" };
    if (summary.scheduled && /^\d{4}-\d{2}-\d{2}/.test(summary.scheduled)) {
      try {
        const daily = await client.getRegularDailySchedule(config.sportId,summary.scheduled.slice(0,10),{
          start:0,limit:config.pageSize
        });
        dailyScheduleCoverage = {
          state:"sampled",
          ...summarizeRegularV1DailyScheduleMarketCoverage(daily.body,eventId)
        };
      } catch (error) {
        dailyScheduleCoverage = {
          state:"failed",
          errorCode:String(error?.code || "REGULAR_V1_DAILY_PROBE_FAILED").slice(0,100)
        };
      }
    }
    const result = {
      state:"complete", eventId, completedAt:new Date().toISOString(),
      httpStatus:200, summary, dailyScheduleCoverage
    };
    await redis.set(resultKey, JSON.stringify(result), { EX:30*24*60*60 });
    await redis.set(markerKey, JSON.stringify({
      state:"complete", completedAt:result.completedAt
    }), { EX:30*24*60*60 });
    logger.info("Sportradar Regular v1 one-shot market probe completed", result);
    return { enabled:true, state:"complete", eventId, marketCount:summary.marketCount, dailyScheduleCoverage:dailyScheduleCoverage.state };
  } catch (error) {
    const result = {
      state:"failed", eventId, completedAt:new Date().toISOString(),
      errorCode:String(error?.code || "REGULAR_V1_MARKET_PROBE_FAILED").slice(0,100),
      errorDetails:error?.topLevelKeys ? { topLevelKeys:error.topLevelKeys, objectKeys:error.objectKeys, arrayCounts:error.arrayCounts } : null
    };
    await redis.set(resultKey, JSON.stringify(result), { EX:30*24*60*60 }).catch(()=>{});
    await redis.set(markerKey, JSON.stringify({
      state:"failed", completedAt:result.completedAt, errorCode:result.errorCode
    }), { EX:30*24*60*60 }).catch(()=>{});
    logger.warn("Sportradar Regular v1 one-shot market probe failed", result);
    return { enabled:true, state:"failed", eventId, errorCode:result.errorCode };
  }
}

async function runEplRegularV1OneShot(config, client, ledger, date) {
  const fixtures = await query(`
    SELECT provider_event_id
    FROM sportsbook_v2_events
    WHERE competition_id='sr:competition:17'
      AND scheduled_at >= ($1::date::timestamp AT TIME ZONE 'UTC')
      AND scheduled_at < (($1::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC')
      AND scheduled_at > now()+interval '5 minutes'
      AND lower(event_status) IN ('not_started','scheduled')
      AND COALESCE((provider_payload->'sport_event'->>'start_time_confirmed')::boolean,FALSE)=TRUE
    ORDER BY scheduled_at,provider_event_id
  `, [date]);
  if (fixtures.rowCount !== 7) {
    const error = new Error("REGULAR_V1_EPL_ONESHOT_EXPECTED_SEVEN_FIXTURES");
    error.code = error.message;
    error.fixtureCount = fixtures.rowCount;
    throw error;
  }

  const eventIds = fixtures.rows.map(row => String(row.provider_event_id));
  const events = [];
  client.calls = [];
  for (const eventId of eventIds) {
    if (client.calls.length >= config.maxCallsPerCycle) {
      throw new Error("REGULAR_V1_EPL_ONESHOT_CALL_CAP_EXCEEDED");
    }
    const response = await client.getRegularSportEventMarkets(eventId);
    const fetchedAt = new Date().toISOString();
    const event = normalizeRegularV1SportEventMarkets(response.body,fetchedAt);
    if (event.id !== eventId || event.scheduled.slice(0,10) !== date) {
      throw new Error("REGULAR_V1_EPL_ONESHOT_EVENT_IDENTITY_MISMATCH");
    }
    events.push(event);
  }

  const persisted = await persistRegularV1PartialSnapshot(events,new Date().toISOString());
  const baselineByEvent = await loadRegularV1Baseline(eventIds);
  const baselineRows = eventIds.map(eventId => ({
    eventId,
    baseline: (baselineByEvent.get(eventId) || []).find(item =>
      item.marketCode === "SOCCER_1X2_3WAY" && item.periodCode === "FT" && item.lineValue === null
    ) || null
  }));
  const completeBaselineCount = baselineRows.filter(item => item.baseline !== null).length;
  const sourceTimes = baselineRows.map(item => Date.parse(item.baseline?.sourceUpdatedAt || ""))
    .filter(Number.isFinite);
  const quota = await getRegularV1QuotaUsage(ledger);
  const status = {
    healthy: completeBaselineCount === 7 && events.length === 7,
    complete: completeBaselineCount === 7 && events.length === 7,
    oneShot:true,oneShotDate:date,competitionId:"sr:competition:17",
    calls:client.calls.length,fixtureCount:events.length,
    baselineFixtures:completeBaselineCount,
    oldestBaselineUpdatedAt:sourceTimes.length ? new Date(Math.min(...sourceTimes)).toISOString() : null,
    newestBaselineUpdatedAt:sourceTimes.length ? new Date(Math.max(...sourceTimes)).toISOString() : null,
    persisted,quota,completedAt:new Date().toISOString()
  };
  await redis.set(STATUS_KEY,JSON.stringify(status),{EX:CACHE_TTL_SECONDS});
  await redis.set(HEARTBEAT_KEY,status.completedAt,{
    EX:Math.ceil(Math.max(config.pollIntervalMs*3,3*60*60*1000)/1000)
  });
  if (!status.complete) {
    const error = new Error("REGULAR_V1_EPL_ONESHOT_BASELINE_INCOMPLETE");
    error.code = error.message;
    error.fixtureCount = events.length;
    error.baselineFixtures = completeBaselineCount;
    throw error;
  }
  return status;
}

async function runCycle(config, client, ledger, { oneShot = false } = {}) {
  const token = randomUUID();
  const lock = await redis.set(LOCK_KEY,token,{NX:true,PX:30*60*1000});
  if (!lock) return { skipped:"another Regular v1 worker owns the polling lock" };
  client.calls = [];
  client.cycleId = new Date(Math.floor(Date.now() / config.pollIntervalMs) * config.pollIntervalMs).toISOString();
  try {
    const now = Date.now();
    const candidates = [];
    const blockedDates = [];
    for (let day=0;day<=config.daysAhead;day+=1) {
      const date = utcDate(day,now);
      const cache = await readDateCache(date);
      let lastSuccess = Number(await redis.get(SUCCESS_PREFIX + date) || 0);
      const lastAttempt = Number(await redis.get(ATTEMPT_PREFIX + date) || 0);
      const fetchedAt = Date.parse(String(cache?.fetchedAt || ""));
      let cacheReady = isRegularV1DateCacheReady(cache,date,now);
      if (cache && cache.persisted !== true && Number.isFinite(fetchedAt) &&
          fetchedAt <= now + 60_000 && now - fetchedAt <= 26 * 60 * 60 * 1000) {
        await persistDateCache(date,cache,{ recovered:true });
        cacheReady = true;
        lastSuccess = fetchedAt;
      } else if (cache?.persisted === true && (!lastSuccess || lastSuccess <= 0) &&
          Number.isFinite(fetchedAt) && fetchedAt <= now + 60_000) {
        await redis.set(SUCCESS_PREFIX + date,String(fetchedAt),{EX:CACHE_TTL_SECONDS});
        lastSuccess = fetchedAt;
      }
      const failureState = await readRegularV1FailureState(redis,date);
      const failureBackoffActive = failureState?.consecutiveFailures > 0 &&
        now < failureState.nextEligibleAt;
      if (failureBackoffActive) {
        if (!cacheReady) blockedDates.push({date,nextEligibleAt:failureState.nextEligibleAt});
        continue;
      }
      if (oneShot || !cacheReady || await shouldRefreshRegularV1Date(
        day,now,lastSuccess,lastAttempt,config.pollIntervalMs,date,redis
      )) {
        candidates.push({date,day});
      }
    }

    const results = [];
    const failedDates = [];
    for (const candidate of candidates) {
      if (client.calls.length >= config.maxCallsPerCycle) break;
      await redis.set(ATTEMPT_PREFIX + candidate.date,String(now),{EX:CACHE_TTL_SECONDS});
      try {
        results.push(await fetchDate(config,client,candidate.date));
      } catch (error) {
        await recordRegularV1Failure(redis,candidate.date,error,Date.now());
        if(Array.isArray(error?.partialEvents)&&error.partialEvents.length>0) {
          failedDates.push({
            date:candidate.date,
            code:String(error?.code||"REGULAR_V1_PARTIAL_DATE_FAILED").slice(0,100),
            partialEventCount:Number(error?.partialEventCount)||error.partialEvents.length
          });
          continue;
        }
        throw error;
      }
    }
    const snapshot = await buildAggregateSnapshot(config,now);
    const marketProbe = oneShot ? { enabled:false, skipped:"one_shot_targeted_refresh" } : await runRegularMarketProbe(config,client);
    // Reset failures only after the date's PostgreSQL transaction and Redis date
    // cache have succeeded, and the aggregate HT snapshot has been published.
    for (const date of snapshot.dates) {
      await resetRegularV1FailureState(redis,date,Date.now());
    }
    const quota = await getRegularV1QuotaUsage(ledger);
    const completedAt = new Date().toISOString();
    const status = {
      healthy:snapshot.complete===true&&blockedDates.length===0&&failedDates.length===0,
      complete:snapshot.complete,oneShot,oneShotDate:oneShot?utcDate(0,now):null,completedAt,
      nextEligibleAt:await getNextRegularV1RetryAt(config,Date.now()),
      calls:client.calls.length,processedDates:results,
      pendingDates:snapshot.pendingDates,blockedDates,failedDates,eventCount:snapshot.events.length,
      marketCount:snapshot.events.reduce((sum,event)=>sum+event.markets.length,0),
      quota,marketProbe
    };
    await redis.set(STATUS_KEY,JSON.stringify(status),{EX:CACHE_TTL_SECONDS});
    await redis.set(HEARTBEAT_KEY,completedAt,{
      EX:Math.ceil(Math.max(config.pollIntervalMs*3,3*60*60*1000)/1000)
    });
    return status;
  } finally {
    await redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
      {keys:[LOCK_KEY],arguments:[token]}
    );
  }
}

async function main() {
  const config = loadRegularV1Config();
  if (!config.enabled) {
    logger.info("Sportradar Regular v1 worker disabled; no provider requests or database writes will be made");
    return;
  }
  await connectRedis();
  const ledger = createAuthoritativeQuotaLedger({ pool: quotaLedgerPool, cache: redis });
  await Promise.all([
    ledger.ensureAccount({
      accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Provider,
      providerProduct: "REGULAR_V1", budgetScope: "PROVIDER",
      quotaLimit: config.providerQuotaPer30Days, safetyFloor: 0
    }),
    ledger.ensureAccount({
      accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Managed,
      providerProduct: "REGULAR_V1", budgetScope: "MANAGED",
      quotaLimit: config.managedBudgetPer30Days, safetyFloor: config.headroomCallsPer30Days
    }),
    ledger.ensureAccount({
      accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Worker,
      providerProduct: "REGULAR_V1", budgetScope: "WORKER",
      quotaLimit: config.workerCallsLimitPer30Days, safetyFloor: 0
    })
  ]);
  if (!config.oneShot && String(process.env.SPORTRADAR_REGULAR_CLEAR_FAILURE_BACKOFF_ON_START || "").toLowerCase() === "true") {
    const resetMarker = "sportsbook:regular-v1:failure-reset-once:v3";
    const claimed = await redis.set(resetMarker, new Date().toISOString(), { NX: true, EX: 30 * 24 * 60 * 60 });
    if (claimed) {
      const resetDates = [];
      for (let day = 0; day <= config.daysAhead; day += 1) {
        const date = utcDate(day, Date.now());
        await redis.del(FAILURE_STATE_PREFIX + date);
        await redis.del(ATTEMPT_PREFIX + date);
        resetDates.push(date);
      }
      logger.warn("Regular v1 retry backoff and attempt markers cleared once after pooler configuration change", {
        dates: resetDates.length
      });
    }
  }
  const client = new SportradarClient({
    apiKey:config.apiKey,regularBaseUrl:config.regularBaseUrl,
    requestTimeoutMs:config.requestTimeoutMs
  },{
    signal:shutdown.signal,
    requireQuota:true,
    ...createQuotaLedgerHooks({
      ledger,
      budgets: [
        { accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Provider },
        { accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Managed },
        { accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Worker }
      ],
      purposeDefault: "routine",
      waitForSlot: signal => waitForRegularV1Request(redis,{signal})
    }),
    onRateLimit:({retryAfter})=>applyRegularV1RateLimitCooldown(redis,retryAfter),
    onWarning:details=>logger.warn(details.code,details),
    onResponse:details=>logger.info("Sportradar Regular v1 response",{
      httpStatus:details.httpStatus,requestPath:details.requestPath,
      requestPagination:details.requestPagination,pagination:details.pagination,
      providerGeneratedAt:details.providerGeneratedAt,eventBoundaryIds:details.eventBoundaryIds,
      regularMarketCoverage:details.regularMarketCoverage,
      responseFormat:details.responseFormat,xmlEventCount:details.xmlEventCount,
      xmlBoundaryIds:details.xmlBoundaryIds,rawTextLength:details.rawTextLength,
      cacheControl:details.cacheControl,etag:details.etag,responseDate:details.responseDate,xCache:details.xCache,
      arrayCounts:details.arrayCounts,topLevelKeys:details.topLevelKeys
    })
  });

  logger.info("Sportradar Regular v1 markets worker started",{
    accessLevel:config.accessLevel,pollMinutes:config.pollIntervalMs/60000,
    daysAhead:config.daysAhead,pageSize:config.pageSize,
    maxPagesPerDate:config.maxPagesPerDate,
    providerQuota30Days:config.providerQuotaPer30Days,
    initialProviderUsage30Days:config.initialCallsUsed30Days,
    initialManagedUsage30Days:config.initialManagedCallsUsed30Days,
    initialWorkerUsage30Days:config.initialWorkerCallsUsed30Days,
    internalManagedBudget30Days:config.managedBudgetPer30Days,
    safetyHeadroom:config.headroomCallsPer30Days
  });

  if (config.oneShot) {
    const oneShotDate = String(process.env.SPORTSBOOK_REGULAR_V1_ONESHOT_DATE || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(oneShotDate) || ![utcDate(0),utcDate(1)].includes(oneShotDate)) {
      throw new Error("REGULAR_V1_ONE_SHOT_DATE_MUST_BE_CURRENT_UTC_DATE");
    }
    const claimed = await redis.set(ONE_SHOT_PREFIX + oneShotDate, new Date().toISOString(), {
      NX:true, EX:30*24*60*60
    });
    if (!claimed) {
      const raw = await redis.get(STATUS_KEY);
      let prior = null;
      try { prior = raw ? JSON.parse(raw) : null; } catch { prior = null; }
      if (prior?.oneShot === true && prior?.oneShotDate === oneShotDate && prior?.complete === true) {
        logger.info("Regular v1 one-shot date already completed; duplicate run skipped", {
          date:oneShotDate,calls:prior.calls,eventCount:prior.eventCount,marketCount:prior.marketCount
        });
        return;
      }
      throw new Error("REGULAR_V1_ONE_SHOT_ALREADY_ATTEMPTED_INCOMPLETE");
    }
    const result = await runEplRegularV1OneShot(config,client,ledger,oneShotDate);
    if (result.complete !== true || result.healthy !== true || result.fixtureCount !== 7 ||
        result.baselineFixtures !== 7 || result.calls > 10) {
      throw new Error("REGULAR_V1_ONE_SHOT_SNAPSHOT_INCOMPLETE");
    }
    logger.info("Sportradar Regular v1 EPL one-shot baseline refresh completed", {
      date:oneShotDate,calls:result.calls,fixtureCount:result.fixtureCount,
      baselineFixtures:result.baselineFixtures,quota:result.quota
    });
    return;
  }

  while (!stopping) {
    let nextPollDelayMs = config.pollIntervalMs;
    try {
      const result = await runCycle(config,client,ledger);
      logger.info("Sportradar Regular v1 markets sync cycle finished",result);
      if (Number.isFinite(result.nextEligibleAt)) {
        nextPollDelayMs = Math.min(
          config.pollIntervalMs,
          Math.max(1000,result.nextEligibleAt - Date.now())
        );
      }
    } catch (error) {
      const nextEligibleAt = await getNextRegularV1RetryAt(config,Date.now()).catch(()=>null);
      nextPollDelayMs = Number.isFinite(nextEligibleAt)
        ? Math.min(config.pollIntervalMs,Math.max(1000,nextEligibleAt-Date.now()))
        : Math.min(config.pollIntervalMs,HOUR_MS);
      const quota = await getRegularV1QuotaUsage(ledger).catch(()=>null);
      const status = {
        healthy:false,attemptedAt:new Date().toISOString(),
        nextEligibleAt,
        code:error?.code || "REGULAR_V1_SYNC_FAILED",
        errorName:String(error?.name || "Error").slice(0,80),
        errorMessage:String(error?.message || "").slice(0,240),
        cacheDiagnostics:Array.isArray(error?.cacheDiagnostics) ? error.cacheDiagnostics : null,
        blockedDates:Array.isArray(error?.blockedDates) ? error.blockedDates : null,
        paginationDiagnostics:error?.code?.startsWith("SPORTRADAR_REGULAR_PAGINATION_") ||
          error?.code === "SPORTRADAR_REGULAR_EVENT_ID_INVALID" ? {
          offset:error.offset ?? null,
          pageItemIndex:error.pageItemIndex ?? null,
          duplicateEventId:error.duplicateEventId ?? null,
          firstOffset:error.firstOffset ?? null,
          firstPageItemIndex:error.firstPageItemIndex ?? null,
          limit:error.limit ?? null,
          pageEventCount:error.pageEventCount ?? null,
          resultHeader:error.resultHeader ?? null,
          maxResultsHeader:error.maxResultsHeader ?? null,
          xmlProbe:error.xmlProbe ?? null,
          xmlProbeOnly:error.xmlProbeOnly ?? false
        } : null,
        eventIdentityDiagnostics:error?.code === "SPORTRADAR_REGULAR_EVENT_ID_INVALID" ? {
          offset:error.offset ?? null,
          pageItemIndex:error.pageItemIndex ?? null,
          eventRowKeys:error.eventRowKeys ?? [],
          sportEventType:error.sportEventType ?? null,
          sportEventKeys:error.sportEventKeys ?? [],
          sportEventIdType:error.sportEventIdType ?? null,
          sportEventIdPreview:error.sportEventIdPreview ?? null,
          sportEventIdLength:error.sportEventIdLength ?? null
        } : null,
        quota
      };
      await redis.set(STATUS_KEY,JSON.stringify(status),{EX:900}).catch(()=>{});
      logger.warn("Sportradar Regular v1 markets sync stopped safely",status);
    }
    await sleep(nextPollDelayMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}

process.once("SIGTERM",()=>{stopping=true;shutdown.abort();});
process.once("SIGINT",()=>{stopping=true;shutdown.abort();});

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error=>{
    logger.error("Sportradar Regular v1 worker failed to start",{
      code:error?.code || "REGULAR_V1_WORKER_START_FAILED"
    });
    process.exitCode=1;
  }).finally(async()=>{
    await closeRedis().catch(()=>{});
    await Promise.all([closeSportsbookDatabase(),closeCoreDatabase()]).catch(()=>{});
  });
}
