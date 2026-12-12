import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase } from "./db.js";
import { logger } from "../logger.js";
import { SportradarClient } from "./sportradar-client.js";
import { loadRegularV1Config } from "./regular-v1-config.js";
import { runRegularV1TournamentScheduleProbe } from "./regular-v1-tournament-probe.js";
import {
  buildRegularV1AggregateSnapshot,
  normalizeRegularV1DailySchedule
} from "./regular-v1-normalize.js";
import { persistRegularV1Snapshot } from "./regular-v1-repository.js";
import {
  reserveRegularV1Call, getRegularV1QuotaUsage,
  waitForRegularV1Request, applyRegularV1RateLimitCooldown
} from "./regular-v1-quota.js";

const LOCK_KEY = "sportsbook:regular-v1:poll-lock:v1";
const STATUS_KEY = "sportsbook:regular-v1:status:v1";
const HEARTBEAT_KEY = "sportsbook:regular-v1:heartbeat:v1";
const SUCCESS_PREFIX = "sportsbook:regular-v1:last-success:";
const ATTEMPT_PREFIX = "sportsbook:regular-v1:last-attempt:";
const DATE_CACHE_PREFIX = "sportsbook:regular-v1:date:";
const SNAPSHOT_KEY = "sportsbook:regular-v1:ht-snapshot:v1";
const CACHE_TTL_SECONDS = 5 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const shutdown = new AbortController();
let stopping = false;

function utcDate(offset, now = Date.now()) {
  return new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
}

export function shouldRefreshRegularV1Date(day, now, lastSuccess, lastAttempt, pollIntervalMs = 72 * 60 * 60 * 1000) {
  if (!Number.isSafeInteger(day) || day < 0 || day > 3 ||
      !Number.isFinite(now) || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 1) {
    throw new TypeError("REGULAR_V1_REFRESH_SCHEDULE_INVALID");
  }
  const interval = pollIntervalMs;
  const hasSuccessfulSnapshot = Number.isFinite(lastSuccess) && lastSuccess > 0;
  if (!hasSuccessfulSnapshot) return true;
  return now - lastSuccess >= interval &&
    (!Number.isFinite(lastAttempt) || lastAttempt <= 0 || now - lastAttempt >= interval);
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
  const snapshot = buildRegularV1AggregateSnapshot({
    sportId: config.sportId,
    daysAhead: config.daysAhead,
    caches: caches.filter(Boolean),
    now
  });
  await redis.set(SNAPSHOT_KEY, JSON.stringify(snapshot), { EX:CACHE_TTL_SECONDS });
  return snapshot;
}

async function fetchDate(config, client, date) {
  const result = await client.getAllRegularDailySchedule(config.sportId,date,{
    pageSize:config.pageSize,maxPages:config.maxPagesPerDate
  });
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

async function runCycle(config, client) {
  const token = randomUUID();
  const lock = await redis.set(LOCK_KEY,token,{NX:true,PX:30*60*1000});
  if (!lock) return { skipped:"another Regular v1 worker owns the polling lock" };
  client.calls = [];
  try {
    const now = Date.now();
    const candidates = [];
    for (let day=0;day<=config.daysAhead;day+=1) {
      const date = utcDate(day,now);
      const cache = await readDateCache(date);
      let lastSuccess = Number(await redis.get(SUCCESS_PREFIX + date) || 0);
      const lastAttempt = Number(await redis.get(ATTEMPT_PREFIX + date) || 0);
      const fetchedAt = Date.parse(String(cache?.fetchedAt || ""));
      if (cache && cache.persisted !== true && Number.isFinite(fetchedAt) &&
          fetchedAt <= now + 60_000 && now - fetchedAt <= 26 * 60 * 60 * 1000) {
        await persistDateCache(date,cache,{ recovered:true });
        lastSuccess = fetchedAt;
      } else if (cache?.persisted === true && (!lastSuccess || lastSuccess <= 0) &&
          Number.isFinite(fetchedAt) && fetchedAt <= now + 60_000) {
        await redis.set(SUCCESS_PREFIX + date,String(fetchedAt),{EX:CACHE_TTL_SECONDS});
        lastSuccess = fetchedAt;
      }
      if (shouldRefreshRegularV1Date(day,now,lastSuccess,lastAttempt,config.pollIntervalMs)) {
        candidates.push({date,day});
      }
    }

    const results = [];
    for (const candidate of candidates) {
      if (client.calls.length >= config.maxCallsPerCycle) break;
      await redis.set(ATTEMPT_PREFIX + candidate.date,String(now),{EX:CACHE_TTL_SECONDS});
      results.push(await fetchDate(config,client,candidate.date));
    }
    const snapshot = await buildAggregateSnapshot(config,now);
    const quota = await getRegularV1QuotaUsage(redis,config);
    const completedAt = new Date().toISOString();
    const status = {
      healthy:true,complete:snapshot.complete,completedAt,
      calls:client.calls.length,processedDates:results,
      pendingDates:snapshot.pendingDates,eventCount:snapshot.events.length,
      marketCount:snapshot.events.reduce((sum,event)=>sum+event.markets.length,0),
      quota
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
  const client = new SportradarClient({
    apiKey:config.apiKey,regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:config.providerQuotaPer30Days,
    initialCallsUsed30Days:config.initialCallsUsed30Days,
    requestTimeoutMs:config.requestTimeoutMs
  },{
    beforeRequest:async()=>{
      await waitForRegularV1Request(redis);
      await reserveRegularV1Call(redis,config,Date.now(),{purpose:"worker"});
    },
    onRateLimit:({retryAfter})=>applyRegularV1RateLimitCooldown(redis,retryAfter),
    onResponse:details=>logger.info("Sportradar Regular v1 response",{
      httpStatus:details.httpStatus,requestPath:details.requestPath,
      requestPagination:details.requestPagination,pagination:details.pagination,
      providerGeneratedAt:details.providerGeneratedAt,eventBoundaryIds:details.eventBoundaryIds,
      responseFormat:details.responseFormat,xmlEventCount:details.xmlEventCount,
      xmlBoundaryIds:details.xmlBoundaryIds,rawTextLength:details.rawTextLength,
      cacheControl:details.cacheControl,etag:details.etag,responseDate:details.responseDate,xCache:details.xCache,
      arrayCounts:details.arrayCounts,topLevelKeys:details.topLevelKeys
    })
  });

  logger.info("Sportradar Regular v1 HT worker started",{
    accessLevel:config.accessLevel,pollMinutes:config.pollIntervalMs/60000,
    daysAhead:config.daysAhead,pageSize:config.pageSize,
    maxPagesPerDate:config.maxPagesPerDate,
    providerQuota30Days:config.providerQuotaPer30Days,
    initialProviderUsage30Days:config.initialCallsUsed30Days,
    internalManagedBudget30Days:config.managedBudgetPer30Days,
    revalidationReserve:config.betRevalidationCallsPer30Days
  });

  const tournamentProbeId = String(process.env.SPORTRADAR_REGULAR_TOURNAMENT_PROBE_ID || "").trim();
  if (tournamentProbeId) {
    await runRegularV1TournamentScheduleProbe({
      redisClient:redis,client,tournamentId:tournamentProbeId,logger
    }).catch(error => {
      logger.warn("Regular v1 tournament schedule probe failed safely", {
        code:error?.code || "SPORTRADAR_REGULAR_TOURNAMENT_PROBE_FAILED"
      });
    });
  }

  while (!stopping) {
    try {
      const result = await runCycle(config,client);
      logger.info("Sportradar Regular v1 HT sync completed",result);
    } catch (error) {
      const quota = await getRegularV1QuotaUsage(redis,config).catch(()=>null);
      const status = {
        healthy:false,attemptedAt:new Date().toISOString(),
        code:error?.code || "REGULAR_V1_SYNC_FAILED",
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
        quota
      };
      await redis.set(STATUS_KEY,JSON.stringify(status),{EX:900}).catch(()=>{});
      logger.warn("Sportradar Regular v1 HT sync stopped safely",status);
    }
    await sleep(config.pollIntervalMs,undefined,{signal:shutdown.signal}).catch(()=>{});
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
    await closeDatabase().catch(()=>{});
  });
}
