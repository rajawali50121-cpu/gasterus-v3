import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase } from "./db.js";
import { logger } from "../logger.js";
import { loadSportsbookConfig, isSportradarOddsEnabled } from "./config.js";
import { SportradarClient } from "./sportradar-client.js";
import { normalizeDailySportEventMarkets } from "./normalize.js";
import { getSportradarQuotaUsage, reserveSportradarCall, waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";
import { persistSportsbookSnapshot } from "./repository.js";
import { setSportsbookHalt, getSportsbookHalt, clearSportsbookHalt } from "./halt.js";
import { marketDateCacheKey, isUsableMarketDateCache, selectFutureMarketRefreshCandidate } from "./market-date-cache.js";

const SNAPSHOT_KEY = "sportsbook:next:snapshot:v1";
const LOCK_KEY = "sportsbook:next:poll-lock:v1";
const HEARTBEAT_KEY = "sportsbook:next:worker-heartbeat:v1";
const FEED_STATUS_KEY = "sportsbook:next:feed-status:v1";
const COVERAGE_KEY = "sportsbook:next:coverage:v1";
const COVERAGE_TTL_SECONDS = 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const shutdownController = new AbortController();
let stopping = false;
const shutdownController = new AbortController();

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

function utcDate(offset, nowMs = Date.now()) {
  return new Date(nowMs + offset * DAY_MS).toISOString().slice(0, 10);
}

async function refreshCoverage(config, client, { allowFetch = true, redisClient = redis, now = Date.now } = {}) {
  const cached = await redisClient.get(COVERAGE_KEY);
  if (cached) {
    try {
      const value = JSON.parse(cached);
      if (value?.checkedAt && now() - Date.parse(value.checkedAt) < COVERAGE_TTL_SECONDS * 1000) return value;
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
    checkedAt: new Date(now()).toISOString(),
    sport: { id: selectedSport.id, name: selectedSport.name, type: selectedSport.type || null },
    books: books.map(book => ({ id: book.id, name: book.name })),
    competitions: competitions
      .filter(item => item?.markets === true)
      .map(item => ({ id: item.id, name: item.name, markets: item.markets === true }))
  };
  await redisClient.set(COVERAGE_KEY, JSON.stringify(coverage), { EX: COVERAGE_TTL_SECONDS });
  return coverage;
}

export async function runCycle(config, client, { redisClient = redis, persistSnapshot = persistSportsbookSnapshot, now = Date.now } = {}) {
  const token = randomUUID();
  const lock = await redisClient.set(LOCK_KEY, token, { NX: true, PX: 30 * 60 * 1000 });
  if (!lock) return { skipped: "another worker owns the poll lock" };

  client.cycleCalls = 0;
  const events = new Map();
  const freshEvents = new Map();
  const marketFeeds = [];
  const freshScopes = [];
  const errors = [];
  let quotaLimited = false;
  let quotaReason = null;
  let quotaDetails = null;
  let budgetLimited = false;
  let futureRefreshDeferred = false;
  let coverage = null;
  const today = utcDate(0, now());
  const futureCandidates = [];

  try {
    // Future-day feeds are cached only after complete pagination. Keep the
    // last-known-good cache visible while refreshing one overdue date/cycle.
    for (const sportId of config.sportIds) {
      for (let day = 1; day <= config.daysAhead; day += 1) {
        const date = utcDate(day, now());
        const key = marketDateCacheKey(sportId, date);
        const raw = await redisClient.get(key);
        let cache = null;
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (isUsableMarketDateCache(parsed) &&
                parsed.sportId === sportId && parsed.date === date) cache = parsed;
          } catch { /* invalid cache is treated as missing and re-fetched */ }
        }
        futureCandidates.push({ sportId, date, key, cache });
      }
    }

    // If daily coverage discovery is due, reserve its three requests and
    // defer future refresh until a later cycle.
    let coverageCacheFresh = false;
    const coverageRaw = await redisClient.get(COVERAGE_KEY);
    if (coverageRaw) {
      try {
        const cached = JSON.parse(coverageRaw);
        const checkedAt = Date.parse(cached?.checkedAt || "");
        coverageCacheFresh = Number.isFinite(checkedAt) &&
          now() - checkedAt >= 0 &&
          now() - checkedAt < COVERAGE_TTL_SECONDS * 1000;
      } catch { /* refresh malformed coverage cache below */ }
    }
    const futureCandidate = coverageCacheFresh
      ? selectFutureMarketRefreshCandidate(
          futureCandidates.map(({ sportId, date, cache }) => ({ sportId, date, cache })),
          now(),
          config.futureMarketRefreshIntervalMs
        )
      : null;

    async function fetchMarketDate(sportId, date, { future = false } = {}) {
      const result = await client.getAllDailySportEventMarkets(sportId, date, {
        pageSize: config.marketPageSize,
        maxPages: 1000
      });
      if (result.pagination?.complete !== true) {
        const error = new Error("SPORTRADAR_FEED_PAGINATION_INCOMPLETE");
        error.code = error.message;
        error.pagination = result.pagination;
        throw error;
      }
      const fetchedAt = new Date(now()).toISOString();
      const rows = normalizeDailySportEventMarkets(result.body, sportId, fetchedAt)
        .map(event => ({ ...event, marketSnapshotAt: fetchedAt, marketFeedDate: date }));
      marketFeeds.push({
        sportId, date, maxResults: result.pagination?.total ?? null,
        pages: result.pagination?.pages ?? 0, returned: result.pagination?.received ?? 0,
        complete: true, cached: false, fetchedAt
      });
      freshScopes.push({ sportId, date, ids: rows.map(event => event.id) });
      for (const event of rows) {
        events.set(event.id, event);
        freshEvents.set(event.id, event);
      }
      if (future) {
        await redisClient.set(marketDateCacheKey(sportId, date), JSON.stringify({
          version: 1, sportId, date, fetchedAt,
          pagination: result.pagination, events: rows
        }), { EX: config.marketDateCacheTtlSeconds });
      }
      return rows;
    }

    // Current UTC date remains refreshed on every poll cycle.
    for (const sportId of config.sportIds) {
      try {
        await fetchMarketDate(sportId, today);
      } catch (error) {
        if (error?.code === "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED") {
          budgetLimited = true;
          break;
        }
        if (["SPORTRADAR_HOURLY_QUOTA_EXHAUSTED", "SPORTRADAR_30_DAY_QUOTA_EXHAUSTED"].includes(error?.code)) {
          quotaLimited = true;
          quotaReason = error.code;
          quotaDetails = {
            scope: error.quotaScope || null,
            used: error.quotaUsed ?? null,
            limit: error.quotaLimit ?? null,
            retryAfter: error.retryAfter || null
          };
          break;
        }
        throw error;
      }
      if (quotaLimited || budgetLimited) break;
    }

    // Refresh at most one future date per cycle. An incomplete request never
    // replaces the cache, and a cycle-budget deferral preserves the last copy.
    if (!quotaLimited && !budgetLimited && futureCandidate &&
        client.cycleCalls < config.maxCallsPerCycle) {
      try {
        await fetchMarketDate(futureCandidate.sportId, futureCandidate.date, { future: true });
      } catch (error) {
        if (error?.code === "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED") {
          futureRefreshDeferred = true;
        } else if (["SPORTRADAR_HOURLY_QUOTA_EXHAUSTED", "SPORTRADAR_30_DAY_QUOTA_EXHAUSTED"].includes(error?.code)) {
          quotaLimited = true;
          quotaReason = error.code;
          quotaDetails = {
            scope: error.quotaScope || null,
            used: error.quotaUsed ?? null,
            limit: error.quotaLimit ?? null,
            retryAfter: error.retryAfter || null
          };
        } else {
          throw error;
        }
      }
    }

    // Include complete cached future days, except a date just replaced from
    // the provider. Cached events retain their original per-feed timestamp.
    for (const candidate of futureCandidates) {
      const replaced = futureCandidate &&
        candidate.sportId === futureCandidate.sportId &&
        candidate.date === futureCandidate.date &&
        marketFeeds.some(feed => feed.sportId === candidate.sportId &&
          feed.date === candidate.date && feed.cached === false);
      if (replaced || !isUsableMarketDateCache(candidate.cache)) continue;
      marketFeeds.push({
        sportId: candidate.sportId, date: candidate.date,
        maxResults: candidate.cache.pagination.total ?? candidate.cache.events.length,
        pages: candidate.cache.pagination.pages ?? 0,
        returned: candidate.cache.events.length, complete: true,
        cached: true, fetchedAt: candidate.cache.fetchedAt
      });
      for (const event of candidate.cache.events) events.set(event.id, event);
    }

    const pendingMarketDates = futureCandidates
      .filter(candidate => !isUsableMarketDateCache(candidate.cache) &&
        !marketFeeds.some(feed => feed.sportId === candidate.sportId &&
          feed.date === candidate.date && feed.cached === false))
      .map(({ sportId, date }) => ({ sportId, date }));

    // Metadata discovery is optional and cannot block a complete odds feed.
    const discoveryCalls = 3;
    const canRefreshCoverage = !quotaLimited && !budgetLimited &&
      client.cycleCalls + discoveryCalls <= config.maxCallsPerCycle;
    coverage = await refreshCoverage(config, client, { allowFetch: canRefreshCoverage, redisClient, now });

    const pricedEvents = [...events.values()];
    const freshSnapshotEvents = [...freshEvents.values()];
    const receivedAt = new Date(now()).toISOString();
    const sourceTimes = pricedEvents.map(event =>
      Date.parse(event.providerGeneratedAt || "")
    ).filter(Number.isFinite);
    const currentDateComplete =
      freshScopes.filter(scope => scope.date === today).length === config.sportIds.length;
    const horizonComplete = currentDateComplete &&
      marketFeeds.length >= config.sportIds.length * (config.daysAhead + 1) &&
      pendingMarketDates.length === 0 &&
      marketFeeds.every(feed => feed.complete === true);
    const snapshotComplete = currentDateComplete && !quotaLimited &&
      !budgetLimited && errors.length === 0 &&
      marketFeeds.every(feed => feed.complete === true);

    // Persist only feeds fetched in this cycle. Re-stamping cached future
    // prices would otherwise make old provider odds appear fresh.
    const persisted = snapshotComplete
      ? await persistSnapshot(freshSnapshotEvents, receivedAt, {
          complete: true, scopes: freshScopes
        })
      : {
          skipped: true,
          reason: quotaReason || (budgetLimited
            ? "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED"
            : "SPORTRADAR_CURRENT_DATE_FEED_INCOMPLETE")
        };

    const snapshot = {
      schemaVersion: 1,
      provider: "sportradar-odds-comparison-prematch-v2",
      fetchedAt: receivedAt,
      providerGeneratedAt: sourceTimes.length
        ? new Date(Math.max(...sourceTimes)).toISOString() : null,
      receivedAt,
      complete: snapshotComplete,
      horizonComplete,
      pendingMarketDates,
      emptyFeed: pricedEvents.length === 0,
      callsThisCycle: client.cycleCalls,
      marketPagesThisCycle: marketFeeds
        .filter(feed => feed.cached !== true)
        .reduce((sum, feed) => sum + feed.pages, 0),
      marketFeeds,
      quotaLimited, quotaReason, quotaDetails,
      budgetLimited, futureRefreshDeferred,
      coverage, events: pricedEvents, errors
    };

    if (snapshot.complete) {
      await redisClient.set(SNAPSHOT_KEY, JSON.stringify(snapshot), {
        EX: Math.ceil(config.maxSnapshotAgeMs / 1000)
      });
    }
    await redisClient.set(FEED_STATUS_KEY, JSON.stringify({
      attemptedAt: receivedAt, complete: snapshot.complete,
      horizonComplete, pendingMarketDates, quotaLimited, quotaReason,
      quotaDetails, budgetLimited, futureRefreshDeferred,
      scheduleSync: [], errorCount: errors.length
    }), { EX: Math.ceil(config.maxSnapshotAgeMs / 1000) });
    await redisClient.set(HEARTBEAT_KEY, receivedAt, { EX: 600 });

    return {
      events: pricedEvents.length, scheduled: pricedEvents.length,
      freshEvents: freshSnapshotEvents.length, pendingMarketDates,
      calls: snapshot.callsThisCycle, marketPages: snapshot.marketPagesThisCycle,
      marketFeeds, persisted, errors: errors.length,
      quotaLimited, quotaReason, quotaDetails, budgetLimited,
      futureRefreshDeferred, emptyFeed: snapshot.emptyFeed,
      complete: snapshot.complete, horizonComplete,
      coverageFeeds: coverage ? {
        sport: coverage.sport, bookmakers: coverage.books.length,
        competitionsWithMarkets: coverage.competitions.length,
        checkedAt: coverage.checkedAt
      } : null
    };
  } catch (error) {
    await redisClient.set(FEED_STATUS_KEY, JSON.stringify({
      attemptedAt: new Date(now()).toISOString(), complete: false,
      providerError: error?.code || "SPORTRADAR_POLL_FAILED",
      httpStatus: error?.httpStatus || null, retryAfter: error?.retryAfter || null
    }), { EX: Math.ceil(config.maxSnapshotAgeMs / 1000) }).catch(() => {});
    throw error;
  } finally {
    await redisClient.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", {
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
