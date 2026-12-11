import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase } from "./db.js";
import { logger } from "../logger.js";
import { SportradarClient } from "./sportradar-client.js";
import { loadRegularV1Config } from "./regular-v1-config.js";
import { normalizeRegularV1DailySchedule } from "./regular-v1-normalize.js";
import { persistRegularV1Snapshot } from "./regular-v1-repository.js";
import {
  reserveRegularV1Call, getRegularV1QuotaUsage,
  waitForRegularV1Request, applyRegularV1RateLimitCooldown
} from "./regular-v1-quota.js";

const LOCK_KEY = "sportsbook:regular-v1:poll-lock:v1";
const STATUS_KEY = "sportsbook:regular-v1:status:v1";
const HEARTBEAT_KEY = "sportsbook:regular-v1:heartbeat:v1";
const SUCCESS_PREFIX = "sportsbook:regular-v1:last-success:";
const DATE_CACHE_PREFIX = "sportsbook:regular-v1:date:";
const SNAPSHOT_KEY = "sportsbook:regular-v1:ht-snapshot:v1";
const CACHE_TTL_SECONDS = 5 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const shutdown = new AbortController();
let stopping = false;

function utcDate(offset, now = Date.now()) {
  return new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
}

async function readDateCache(date) {
  const raw = await redis.get(DATE_CACHE_PREFIX + date);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value?.complete === true && value.date === date && Array.isArray(value.events) ? value : null;
  } catch {
    return null;
  }
}

async function buildAggregateSnapshot(config) {
  const dates = Array.from({ length: config.daysAhead + 1 }, (_, index) => utcDate(index));
  const caches = await Promise.all(dates.map(readDateCache));
  const events = new Map();
  const includedDates = [];
  for (const cache of caches) {
    if (!cache) continue;
    includedDates.push(cache.date);
    for (const event of cache.events) events.set(event.id, event);
  }
  const snapshot = {
    provider: "sportradar-odds-comparison-regular-v1",
    sportId: config.sportId,
    complete: includedDates.length > 0,
    fetchedAt: new Date().toISOString(),
    dates: includedDates,
    pendingDates: dates.filter(date => !includedDates.includes(date)),
    events: [...events.values()]
  };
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
  const scope = { sportId:config.sportId,date,ids:events.map(event => event.id) };
  const persisted = await persistRegularV1Snapshot(events,fetchedAt,{
    complete:true,scopes:[scope]
  });
  const cache = {
    date,fetchedAt,generatedAt:result.body.generated_at ?? null,
    complete:true,pagination:result.pagination,events
  };
  await redis.set(DATE_CACHE_PREFIX + date,JSON.stringify(cache),{EX:CACHE_TTL_SECONDS});
  await redis.set(SUCCESS_PREFIX + date,String(Date.now()),{EX:CACHE_TTL_SECONDS});
  return {
    date,events:persisted.events,markets:persisted.markets,prices:persisted.prices,
    pages:result.pagination.pages
  };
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
      const lastSuccess = Number(await redis.get(SUCCESS_PREFIX + date) || 0);
      const interval = day === 0 ? config.pollIntervalMs : config.futureRefreshIntervalMs;
      if (!lastSuccess || now-lastSuccess>=interval) candidates.push({date,day});
    }

    const results = [];
    for (const candidate of candidates) {
      if (client.calls.length >= config.maxCallsPerCycle) break;
      results.push(await fetchDate(config,client,candidate.date));
    }
    const snapshot = await buildAggregateSnapshot(config);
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
    maxCallsPer30Days:config.maxCallsPer30Days,
    initialCallsUsed30Days:config.initialCallsUsed30Days,
    requestTimeoutMs:config.requestTimeoutMs
  },{
    beforeRequest:async()=>{
      await waitForRegularV1Request(redis);
      await reserveRegularV1Call(redis,config,Date.now(),{purpose:"worker"});
    },
    onRateLimit:({retryAfter})=>applyRegularV1RateLimitCooldown(redis,retryAfter),
    onResponse:details=>logger.info("Sportradar Regular v1 response",{
      httpStatus:details.httpStatus,pagination:details.pagination,topLevelKeys:details.topLevelKeys
    })
  });

  logger.info("Sportradar Regular v1 HT worker started",{
    accessLevel:config.accessLevel,pollMinutes:config.pollIntervalMs/60000,
    daysAhead:config.daysAhead,pageSize:config.pageSize,
    maxPagesPerDate:config.maxPagesPerDate,
    quotaLimit30Days:config.maxCallsPer30Days,
    revalidationReserve:config.betRevalidationCallsPer30Days
  });

  while (!stopping) {
    try {
      const result = await runCycle(config,client);
      logger.info("Sportradar Regular v1 HT sync completed",result);
    } catch (error) {
      const quota = await getRegularV1QuotaUsage(redis,config).catch(()=>null);
      const status = {
        healthy:false,attemptedAt:new Date().toISOString(),
        code:error?.code || "REGULAR_V1_SYNC_FAILED",quota
      };
      await redis.set(STATUS_KEY,JSON.stringify(status),{EX:900}).catch(()=>{});
      logger.warn("Sportradar Regular v1 HT sync stopped safely",status);
    }
    await sleep(config.pollIntervalMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}

process.once("SIGTERM",()=>{stopping=true;shutdown.abort();});
process.once("SIGINT",()=>{stopping=true;shutdown.abort();});

main().catch(error=>{
  logger.error("Sportradar Regular v1 worker failed to start",{
    code:error?.code || "REGULAR_V1_WORKER_START_FAILED"
  });
  process.exitCode=1;
}).finally(async()=>{
  await closeRedis().catch(()=>{});
  await closeDatabase().catch(()=>{});
});
