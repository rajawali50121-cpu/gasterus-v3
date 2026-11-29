import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase } from "./db.js";
import { logger } from "../logger.js";
import { loadSportsbookConfig, isSportradarOddsEnabled } from "./config.js";
import { SportradarClient } from "./sportradar-client.js";
import { normalizeDailySchedule, normalizeDailySportEventMarkets } from "./normalize.js";
import { getSportradarQuotaUsage, reserveSportradarCall, waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";
import { persistSportsbookSchedules, persistSportsbookSnapshot } from "./repository.js";
import { setSportsbookHalt, getSportsbookHalt, clearSportsbookHalt } from "./halt.js";

const SNAPSHOT_KEY = "sportsbook:next:snapshot:v1";
const LOCK_KEY = "sportsbook:next:poll-lock:v1";
const HEARTBEAT_KEY = "sportsbook:next:worker-heartbeat:v1";
const FEED_STATUS_KEY = "sportsbook:next:feed-status:v1";
const COVERAGE_KEY = "sportsbook:next:coverage:v1";
const COVERAGE_TTL_SECONDS = 24 * 60 * 60;
const SCHEDULE_CURSOR_PREFIX = "sportsbook:next:schedule-cursor:v1:";
const SCHEDULE_COMPLETE_PREFIX = "sportsbook:next:schedule-complete:v1:";
const SCHEDULE_CACHE_TTL_SECONDS = 60 * 60;
const SCHEDULE_STATUS_KEY = "sportsbook:next:schedule-status:v1";
const SCHEDULE_CURSOR_TTL_SECONDS = 48 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const shutdownController = new AbortController();
let stopping = false;

export function assertSportradarCycleBudget(client, config) {
  const limit = config?.maxCallsPerCycle;
  if (!Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(client?.cycleCalls) || client.cycleCalls < 0) {
    throw new Error("SPORTRADAR_CYCLE_BUDGET_CONFIG_INVALID");
  }
  if (client.cycleCalls >= limit) {
    const error = new Error("SPORTRADAR_CYCLE_BUDGET_EXHAUSTED");
    error.code = error.message;
    throw error;
  }
}

function utcDate(offset) {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
}

async function refreshCoverage(config, client, { allowFetch = true } = {}) {
  const cached = await redis.get(COVERAGE_KEY);
  if (cached) {
    try {
      const value = JSON.parse(cached);
      if (value?.checkedAt && Date.now() - Date.parse(value.checkedAt) < COVERAGE_TTL_SECONDS * 1000) return value;
    } catch { /* refresh malformed cache below */ }
  }

  if (!allowFetch) return null;

  // Official Odds Comparison discovery order: Sports, Books, then
  // Sport Competitions. Never infer a sport, book or competition from IDs.
  // Keep discovery sequential: if Sports is rejected (especially HTTP 429),
  // do not send a queued Books request after the provider cooldown begins.
  const sportsResult = await client.getSports();
  const sports = sportsResult.body?.sports;
  if (!Array.isArray(sports)) {
    const error = new Error("SPORTRADAR_SPORTS_SHAPE_INVALID");
    error.code = error.message;
    throw error;
  }
  const booksResult = await client.getBooks();
  const books = booksResult.body?.books;
  if (!Array.isArray(books)) {
    const error = new Error("SPORTRADAR_BOOKS_SHAPE_INVALID");
    error.code = error.message;
    throw error;
  }

  const selectedSport = sports.find(item => item?.id === config.sportIds[0]);
  if (!selectedSport) {
    const error = new Error("SPORTRADAR_CONFIGURED_SPORT_NOT_ENTITLED");
    error.code = error.message;
    throw error;
  }
  const competitionResult = await client.getCompetitions(selectedSport.id);
  const competitions = competitionResult.body?.competitions;
  if (!Array.isArray(competitions)) {
    const error = new Error("SPORTRADAR_COMPETITIONS_SHAPE_INVALID");
    error.code = error.message;
    throw error;
  }

  const coverage = {
    checkedAt: new Date().toISOString(),
    sport: { id: selectedSport.id, name: selectedSport.name, type: selectedSport.type || null },
    books: books.map(book => ({ id: book.id, name: book.name })),
    competitions: competitions
      .filter(item => item?.markets === true)
      .map(item => ({ id: item.id, name: item.name, markets: item.markets === true }))
  };
  await redis.set(COVERAGE_KEY, JSON.stringify(coverage), { EX: COVERAGE_TTL_SECONDS });
  return coverage;
}

export async function syncDailySchedules(config, client, {
  redisClient = redis,
  persistSchedules = persistSportsbookSchedules,
  now = () => new Date().toISOString(),
  dateForDay = utcDate
} = {}) {
  const rows = [];
  const status = [];
  for (const sportId of config.sportIds) {
    for (let day = 0; day <= config.daysAhead; day += 1) {
      const date = dateForDay(day);
      const completeKey = `${SCHEDULE_COMPLETE_PREFIX}${sportId}:${date}`;
      if (await redisClient.get(completeKey)) continue;
      if (client.cycleCalls >= config.maxCallsPerCycle) {
        status.push({ sportId, date, deferred: true, reason: "CYCLE_BUDGET" });
        continue;
      }
      const cursorKey = `${SCHEDULE_CURSOR_PREFIX}${sportId}:${date}`;
      const cursorRaw = await redisClient.get(cursorKey);
      const start = cursorRaw === null ? 0 : Number(cursorRaw);
      if (!Number.isSafeInteger(start) || start < 0) {
        throw new Error("SPORTRADAR_SCHEDULE_CURSOR_INVALID");
      }
      try {
        const response = await client.getDailySchedules(sportId, date, { start, limit: 50 });
        const scheduleItems = response.body?.schedules;
        if (!Array.isArray(scheduleItems)) {
          throw new Error("SPORTRADAR_DAILY_SCHEDULES_SHAPE_INVALID");
        }
        const normalized = normalizeDailySchedule({ schedules: scheduleItems });
        const receivedAt = now();
        await persistSchedules(normalized, sportId, receivedAt);
        rows.push(...normalized);

        const maxHeader = response.headers.get("x-max-results");
        const resultHeader = response.headers.get("x-result");
        const maxResults = maxHeader === null ? null : Number(maxHeader);
        const receivedCount = resultHeader === null ? null : Number(resultHeader);
        const hasMore = scheduleItems.length > 0 && (
          (maxResults !== null && Number.isFinite(maxResults))
            ? start + scheduleItems.length < maxResults
            : (receivedCount !== null && Number.isFinite(receivedCount))
              ? receivedCount >= 50
              : scheduleItems.length >= 50
        );
        if (hasMore) {
          await redisClient.set(cursorKey, String(start + scheduleItems.length), { EX: SCHEDULE_CURSOR_TTL_SECONDS });
        } else {
          await redisClient.del(cursorKey);
          await redisClient.set(completeKey, receivedAt, { EX: SCHEDULE_CACHE_TTL_SECONDS });
        }
        status.push({
          sportId, date, start, received: scheduleItems.length,
          normalized: normalized.length, complete: !hasMore
        });
      } catch (error) {
        if (["SPORTRADAR_HOURLY_QUOTA_EXHAUSTED","SPORTRADAR_30_DAY_QUOTA_EXHAUSTED","SPORTRADAR_RATE_LIMITED"].includes(error?.code)) {
          status.push({
            sportId, date, deferred: true, quotaLimited: true,
            code: error.code, retryAfter: error.retryAfter || null
          });
          break;
        }
        status.push({ sportId, date, deferred: true, code: error?.code || "SCHEDULE_SYNC_FAILED" });
        logger.warn("Sportradar Daily Schedules sync deferred", {
          sportId, date, code: error?.code || "SCHEDULE_SYNC_FAILED"
        });
        break;
      }
    }
  }
  return { rows, status };
}

async function runCycle(config, client) {
  const token = randomUUID();
  const lock = await redis.set(LOCK_KEY, token, { NX: true, PX: 30 * 60 * 1000 });
  if (!lock) return { skipped: "another worker owns the poll lock" };

  client.cycleCalls = 0;
  const events = new Map();
  const marketFeeds = [];
  const marketScopes = [];
  const errors = [];
  let quotaLimited = false;
  let quotaReason = null;
  let quotaDetails = null;
  let budgetLimited = false;
  let coverage = null;
  try {
    // Daily Sport Event Markets supplies event metadata and prices together.
    // No separate Daily Schedules or Change Log polling is active in this worker.
    for (const sportId of config.sportIds) {
      for (let day = 0; day <= config.daysAhead; day += 1) {
        const date = utcDate(day);
        try {
          const result = await client.getAllDailySportEventMarkets(sportId, date, { pageSize: config.marketPageSize, maxPages: 1000 });
          marketFeeds.push({ sportId, date, maxResults: result.pagination?.total ?? null, pages: result.pagination?.pages ?? 0, returned: result.pagination?.received ?? 0, complete: result.pagination?.complete === true });
          if (result.pagination?.complete !== true) {
            const error = new Error("SPORTRADAR_FEED_PAGINATION_INCOMPLETE");
            error.code = error.message;
            error.pagination = result.pagination;
            throw error;
          }
          const rows = normalizeDailySportEventMarkets(result.body, sportId, new Date().toISOString());
          const mappingEvidence = rows.flatMap(event => (event.markets || [])
            .filter(market => market.id === "sr:market:1" || String(market.name || "").toLowerCase() === "1x2")
            .map(market => ({
              eventId: event.id,
              scheduled: event.scheduled,
              marketId: market.id,
              marketName: market.name,
              specifiers: market.specifiers ?? null,
              live: market.live,
              books: (market.books || []).map(book => ({
                bookId: book.id,
                bookName: book.name,
                outcomeTypes: [...new Set((book.outcomes || []).map(outcome => String(outcome.type || "unknown")))].sort(),
                activeOutcomeCount: (book.outcomes || []).filter(outcome =>
                  outcome.removed !== true && Number.isFinite(outcome.oddsDecimal) && outcome.oddsDecimal > 1
                ).length
              }))
            }))).slice(0, 5);
          if (mappingEvidence.length) {
            logger.info("Sportradar Soccer FT 1X2 mapping evidence", {
              date, sampleCount: mappingEvidence.length, samples: mappingEvidence
            });
          }
          marketScopes.push({ sportId, date, ids: rows.map(event => event.id) });
          for (const event of rows) events.set(event.id, event);
        } catch (error) {
          if (error?.code === "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED") {
            budgetLimited = true;
            break;
          }
          if (["SPORTRADAR_HOURLY_QUOTA_EXHAUSTED","SPORTRADAR_30_DAY_QUOTA_EXHAUSTED"].includes(error?.code)) {
            quotaLimited = true;
            quotaReason = error.code;
            quotaDetails = { scope: error.quotaScope || null, used: error.quotaUsed ?? null, limit: error.quotaLimit ?? null, retryAfter: error.retryAfter || null };
            break;
          }
          throw error;
        }
      }
      if (quotaLimited || budgetLimited) break;
    }

    // Daily Schedules are not polled separately; event metadata and prices
    // are ingested together from the complete Daily Sport Event Markets feed.
    const scheduleSync = { rows: [], status: [] };
    // Keep the market-page count while discovery runs so callsThisCycle reports
    // every reserved provider request, not just the final discovery phase.
    // Discovery is optional metadata. Never let it consume the slots needed by a complete market feed.
    const discoveryCalls = 3;
    const canRefreshCoverage = client.cycleCalls + discoveryCalls <= config.maxCallsPerCycle;
    coverage = await refreshCoverage(config, client, {
      allowFetch: !quotaLimited && !budgetLimited && canRefreshCoverage
    });

    const pricedEvents = [...events.values()];

    const receivedAt = new Date().toISOString();
    const sourceTimes = pricedEvents.map(event => Date.parse(event.providerGeneratedAt || "")).filter(Number.isFinite);
    const snapshot = {
      schemaVersion: 1,
      provider: "sportradar-odds-comparison-prematch-v2",
      fetchedAt: receivedAt,
      providerGeneratedAt: sourceTimes.length ? new Date(Math.max(...sourceTimes)).toISOString() : null,
      receivedAt,
      complete: errors.length === 0 && !quotaLimited && !budgetLimited && marketScopes.length === config.sportIds.length * (config.daysAhead + 1) && marketFeeds.every(feed => feed.complete === true),
      emptyFeed: pricedEvents.length === 0,
      callsThisCycle: client.cycleCalls,
      marketPagesThisCycle: marketFeeds.reduce((sum, feed) => sum + feed.pages, 0), marketFeeds,
      quotaLimited,
      quotaReason,
      quotaDetails,
      budgetLimited,
      coverage,
      scheduleSync: scheduleSync.status,
      events: pricedEvents,
      errors
    };
    // Never replace a last-known-good snapshot with partial or quota-truncated data.
    const persisted = snapshot.complete
      ? await persistSportsbookSnapshot(pricedEvents, snapshot.receivedAt, { complete: snapshot.complete, scopes: marketScopes })
      : { skipped: true, reason: quotaReason || (budgetLimited ? "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED" : (pricedEvents.length === 0 ? "SPORTRADAR_EMPTY_FEED" : "SPORTRADAR_CYCLE_INCOMPLETE")) };
    if (snapshot.complete) {
      await redis.set(SNAPSHOT_KEY, JSON.stringify(snapshot), { EX: Math.ceil(config.maxSnapshotAgeMs / 1000) });
    }
    await redis.set(FEED_STATUS_KEY, JSON.stringify({ attemptedAt: snapshot.receivedAt, complete: snapshot.complete, quotaLimited, quotaReason, quotaDetails, budgetLimited, scheduleSync: scheduleSync.status, errorCount: errors.length }), { EX: Math.ceil(config.maxSnapshotAgeMs / 1000) });
    await redis.set(HEARTBEAT_KEY, snapshot.receivedAt, { EX: 600 });
    return {
      events: pricedEvents.length, scheduled: events.size, calls: snapshot.callsThisCycle,
      marketPages: snapshot.marketPagesThisCycle, marketFeeds, persisted, errors: errors.length, quotaLimited, quotaReason, quotaDetails, budgetLimited, emptyFeed: snapshot.emptyFeed,
      complete: snapshot.complete,
      scheduleSync: scheduleSync.status,
      coverageFeeds: coverage ? {
        sport: coverage.sport,
        bookmakers: coverage.books.length,
        competitionsWithMarkets: coverage.competitions.length,
        checkedAt: coverage.checkedAt
      } : null
    };
  } catch (error) {
    await redis.set(FEED_STATUS_KEY, JSON.stringify({ attemptedAt: new Date().toISOString(), complete: false, providerError: error?.code || "SPORTRADAR_POLL_FAILED", httpStatus: error?.httpStatus || null, retryAfter: error?.retryAfter || null }), { EX: Math.ceil(config.maxSnapshotAgeMs / 1000) }).catch(() => {});
    throw error;
  } finally {
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", {
      keys: [LOCK_KEY], arguments: [token]
    });
  }
}

async function main() {
  const config = loadSportsbookConfig();
  await connectRedis();
  if (process.env.SPORTRADAR_CLEAR_HALT_ON_START === "true") {
    await clearSportsbookHalt(redis);
    logger.warn("Sportradar sportsbook halt manually cleared at startup");
  }
  const existingHalt = await getSportsbookHalt(redis);
  if (existingHalt) {
    logger.error("Sportradar sportsbook worker remains halted; manual reset required", {
      code: existingHalt.code,
      httpStatus: existingHalt.httpStatus,
      haltedAt: existingHalt.haltedAt || null
    });
    return;
  }
  const client = new SportradarClient(config, {
    onResponse: details => logger.info("Sportradar provider response", details),
    onRateLimit: ({ retryAfter }) => applySportradarRateLimitCooldown(redis, retryAfter),
    beforeRequest: async () => {
      assertSportradarCycleBudget(client, config);
      await waitForSportradarRequestSlot(redis);
      await reserveSportradarCall(redis, config);
      client.cycleCalls += 1;
    }
  });
  logger.info("Sportradar sportsbook replacement worker started", {
    pollMinutes: config.pollIntervalMs / 60_000,
    changeLogEnabled: config.changeLogEnabled,
    changeLogPollSeconds: 0,
    minimumCalls30Days: config.minimumCalls30Days,
    sportCount: config.sportIds.length,
    daysAhead: config.daysAhead, targetEvents: config.targetEvents,
    marketPageSize: config.marketPageSize, marketPagesPerCycle: config.marketPagesPerCycle,
    projectedMinimumCalls30Days: config.minimumCalls30Days,
    quotaLimit30Days: config.maxCallsPer30Days,
    syncStrategy: "complete-daily-sport-event-markets-pagination"
  });

  let nextDiscoveryAt = Date.now();
  while (!stopping) {
    const activeHalt = await getSportsbookHalt(redis);
    if (activeHalt) {
      logger.error("Sportradar sportsbook worker halted; no further provider requests will be made", {
        code: activeHalt.code,
        httpStatus: activeHalt.httpStatus,
        haltedAt: activeHalt.haltedAt || null
      });
      break;
    }
    let now = Date.now();
    if (now >= nextDiscoveryAt) {
      client.cycleCalls = 0;
      try {
        const result = await runCycle(config, client);
        const quotaUsage = await getSportradarQuotaUsage(redis, config).catch(() => null);
        logger.info("Sportradar sportsbook discovery completed", { ...result, quotaUsage });
        nextDiscoveryAt = Date.now() + config.pollIntervalMs;
      } catch (error) {
        if (await setSportsbookHalt(redis, error)) {
          stopping = true;
          logger.error("Sportradar sportsbook worker halted after authentication failure", {
            code: error?.code || "SPORTRADAR_AUTH_REJECTED",
            httpStatus: error?.httpStatus
          });
          break;
        }
        logger.warn("Sportradar sportsbook discovery stopped safely", {
          code: error?.code || "SPORTRADAR_POLL_FAILED",
          quotaScope: error?.quotaScope || null,
          quotaUsed: Number.isFinite(error?.quotaUsed) ? error.quotaUsed : null,
          quotaLimit: Number.isFinite(error?.quotaLimit) ? error.quotaLimit : null,
          httpStatus: Number.isFinite(error?.httpStatus) ? error.httpStatus : null,
          retryAfter: error?.retryAfter || null,
          providerMessage: error?.providerMessage || null,
          originId: error?.originId || null
        });
        const retryAfterSeconds = Number(error?.retryAfter);
        const providerDelayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1000 + 1000
          : 0;
        // A failed trial call must not trigger a five-minute retry loop.
        // Keep retries at least as slow as the configured 150-minute cadence.
        nextDiscoveryAt = Date.now() + Math.max(config.pollIntervalMs, providerDelayMs);
      }
    }

    now = Date.now();
    const nextRunAt = nextDiscoveryAt;
    await sleep(Math.max(250, nextRunAt - Date.now()), undefined, { signal: shutdownController.signal }).catch(() => {});
  }
}

if (!isSportradarOddsEnabled()) {
  logger.info("Sportradar Odds Comparison worker disabled; no provider, Redis, or database requests will be made");
  process.exitCode = 0;
} else {
  process.once("SIGTERM", () => { stopping = true; shutdownController.abort(); });
  process.once("SIGINT", () => { stopping = true; shutdownController.abort(); });
  main().catch(async error => {
    logger.error("Sportradar sportsbook worker failed to start", { code: error?.code || "WORKER_START_FAILED", error: error?.message });
    await closeRedis().catch(() => {});
    await closeDatabase().catch(() => {});
    process.exitCode = 1;
  }).finally(async () => {
    await closeRedis().catch(() => {});
    await closeDatabase().catch(() => {});
  });
}
