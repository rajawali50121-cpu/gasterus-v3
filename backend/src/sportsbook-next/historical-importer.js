import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, tx } from "../db.js";
import { quotaLedgerPool, closeDatabase as closeSportsbookDatabase } from "./db.js";
import { logger } from "../logger.js";
import { loadSoccerV4Config } from "./soccer-v4-config.js";
import {
  SoccerV4Client, getSoccerNextPageStart, parseSoccerGeneratedAt
} from "./soccer-v4-client.js";
import {
  waitForSoccerV4RequestSlot, applySoccerV4RateLimitCooldown
} from "./soccer-v4-quota.js";
import { createAuthoritativeQuotaLedger } from "./authoritative-quota-ledger.js";
import { createQuotaLedgerHooks, SPORTRADAR_QUOTA_ACCOUNT_KEYS } from "./quota-ledger-client.js";
import { normalizeSoccerResults, normalizeSportEventId } from "./results.js";
import { persistSoccerResultRevisions } from "./results-repository.js";
import {
  validateHistoricalImportPlan, validateHistoricalSeasonRecords
} from "./historical-import-plan.js";

const IMPORT_LOCK_KEY = "sportsbook:soccer-v4:historical-import-lock:epl-24-25-25-26:v2";
const IMPORT_STATUS_KEY = "sportsbook:soccer-v4:historical-import-status:epl-24-25-25-26:v2";
const IMPORT_ATTEMPT_KEY = "sportsbook:soccer-v4:historical-import-attempt:epl-24-25-25-26:v2";
const CURSOR_PREFIX = "sportsbook:soccer-v4:historical-import-cursor:epl-24-25-25-26:v2:";

function positiveInteger(name, value, min, max) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(name + " is outside its allowed range");
  }
  return parsed;
}

function approvedSeasonIds(raw) {
  const values = String(raw || "").split(",").map(value => value.trim()).filter(Boolean);
  const approved = ["sr:season:118689", "sr:season:130281"];
  if (values.length !== approved.length ||
      values.some((value, index) => value !== approved[index]) ||
      new Set(values).size !== values.length) {
    throw new Error("SPORTSBOOK_HISTORICAL_SEASON_IDS must exactly match the approved EPL 2024/25 and 2025/26 seasons");
  }
  return values;
}

export function isHistoricalImportStatusComplete(status) {
  return status?.complete === true &&
    Number.isSafeInteger(status.seasonsRequested) && status.seasonsRequested > 0 &&
    status.seasonsCompleted === status.seasonsRequested &&
    Number.isSafeInteger(status.eventsReceived) && status.eventsReceived > 0 &&
    Number.isSafeInteger(status.verifiedResults) && status.verifiedResults > 0 &&
    Number.isSafeInteger(status.calls) && status.calls >= 0 &&
    Number.isSafeInteger(status.maxCalls) && status.maxCalls <= 10 && status.calls <= status.maxCalls &&
    Number.isSafeInteger(status.minimumRemaining) && status.minimumRemaining >= 200;
}

function historicalEventParts(item, providerGeneratedAt) {
  const event = item?.sport_event;
  const status = item?.sport_event_status || {};
  const context = event?.sport_event_context || {};
  const competitors = Array.isArray(event?.competitors) ? event.competitors : [];
  const home = competitors.find(value => String(value?.qualifier || "").toLowerCase() === "home");
  const away = competitors.find(value => String(value?.qualifier || "").toLowerCase() === "away");
  const eventId = normalizeSportEventId(event?.id);
  const scheduledAt = event?.start_time;
  if (!eventId || !scheduledAt || !Number.isFinite(Date.parse(scheduledAt)) ||
      !home?.name || !away?.name) return null;
  return {
    eventId,
    sportId: context?.sport?.id || "sr:sport:1",
    competitionId: context?.competition?.id || context?.season?.competition_id || null,
    seasonId: context?.season?.id || null,
    competitionName: context?.competition?.name || context?.category?.name || "Kompetisi belum tersedia",
    scheduledAt: new Date(scheduledAt).toISOString(),
    eventStatus: String(status.status || "unknown").toLowerCase(),
    homeName: String(home.name).trim().slice(0, 180),
    awayName: String(away.name).trim().slice(0, 180),
    providerGeneratedAt,
    payload: {
      ...item,
      fixtureSource: "sportradar-soccer-v4-season-summaries",
      providerGeneratedAt
    }
  };
}

async function persistHistoricalEvents(items, providerGeneratedAt) {
  const events = items.map(item => historicalEventParts(item, providerGeneratedAt)).filter(Boolean);
  return tx(async client => {
    let persisted = 0;
    for (const event of events) {
      const result = await client.query(`
        INSERT INTO sportsbook_v2_events(
          provider_event_id,sport_id,competition_id,competition_name,scheduled_at,
          event_status,home_name,away_name,snapshot_at,provider_generated_at,provider_payload
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9::timestamptz,$10::jsonb)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          sport_id=EXCLUDED.sport_id,
          competition_id=EXCLUDED.competition_id,
          competition_name=EXCLUDED.competition_name,
          scheduled_at=EXCLUDED.scheduled_at,
          event_status=EXCLUDED.event_status,
          home_name=EXCLUDED.home_name,
          away_name=EXCLUDED.away_name,
          snapshot_at=now(),
          provider_generated_at=EXCLUDED.provider_generated_at,
          provider_payload=EXCLUDED.provider_payload
        WHERE sportsbook_v2_events.provider_generated_at IS NULL
           OR EXCLUDED.provider_generated_at > sportsbook_v2_events.provider_generated_at
        RETURNING provider_event_id
      `, [
        event.eventId,event.sportId,event.competitionId,event.competitionName,
        event.scheduledAt,event.eventStatus,event.homeName,event.awayName,
        event.providerGeneratedAt,JSON.stringify(event.payload)
      ]);
      persisted += result.rowCount;
    }
    return { received: items.length, normalized: events.length, persisted };
  });
}

export async function runHistoricalSoccerImport({
  config,
  client,
  redisClient,
  seasonIds,
  seasonRecords,
  maxCalls = 10,
  minimumRemaining = 200,
  competitionId = "sr:competition:17",
  now = Date.now()
}) {
  const plan = validateHistoricalImportPlan({ config, seasonIds, maxCalls, minimumRemaining });
  seasonIds = plan.seasonIds;
  maxCalls = plan.maxCalls;
  minimumRemaining = plan.minimumRemaining;
  competitionId = plan.competitionId;
  const normalizedSeasons = validateHistoricalSeasonRecords({
    seasonIds, seasonRecords, competitionId
  });

  let calls = 0, eventsReceived = 0, eventsPersisted = 0;
  let revisionsInserted = 0, verifiedResults = 0, seasonsCompleted = 0;
  const seasonResults = [];
  for (const season of normalizedSeasons) {
    const seasonId = season.id;
    const startDate = season.startDate;
    const endDate = season.endDate;
    let start = Number(await redisClient.get(CURSOR_PREFIX + seasonId) || 0);
    if (!Number.isSafeInteger(start) || start < 0 || start % 100 !== 0) {
      throw new Error("SOCCER_V4_HISTORICAL_CURSOR_INVALID");
    }
    let complete = false;
    while (!complete && calls < plan.summaryCallBudget) {
      const response = await client.getSeasonSummaries(seasonId, { start, limit: 100 });
      calls += 1;
      const generatedAt = parseSoccerGeneratedAt(response.body.generated_at);
      const summaries = response.body.summaries;
      const eligibleSummaries = summaries.filter(item => {
        const parts = historicalEventParts(item, generatedAt);
        if (!parts || parts.competitionId !== competitionId || parts.seasonId !== seasonId) return false;
        const date = parts.scheduledAt.slice(0, 10);
        return date >= startDate && date <= endDate;
      });
      const eligibleEventIds = new Set(eligibleSummaries
        .map(item => historicalEventParts(item, generatedAt)?.eventId)
        .filter(Boolean));
      const eventPersist = await persistHistoricalEvents(eligibleSummaries, generatedAt);
      const normalized = normalizeSoccerResults(response.body, new Date().toISOString())
        .map(result => ({ ...result, eventId: normalizeSportEventId(result.eventId) }))
        .filter(result => result.eventId !== null && eligibleEventIds.has(result.eventId));
      const resultPersist = await persistSoccerResultRevisions(normalized);
      const nextStart = getSoccerNextPageStart({
        start, limit: 100,
        returned: response.metadata.pageResultCount ?? summaries.length,
        maxResults: response.metadata.maxResults,
        resultCountHeader: response.metadata.resultCountHeader
      });
      eventsReceived += eventPersist.received;
      eventsPersisted += eventPersist.persisted;
      revisionsInserted += resultPersist.inserted;
      verifiedResults += resultPersist.verified;
      complete = nextStart === 0;
      if (complete) {
        await redisClient.del(CURSOR_PREFIX + seasonId);
        seasonsCompleted += 1;
      } else {
        start = nextStart;
        await redisClient.set(CURSOR_PREFIX + seasonId, String(start), { EX: 30 * 24 * 60 * 60 });
      }
      seasonResults.push({
        seasonId, seasonName: season.name, startDate, endDate,
        start: complete ? start : start - 100,
        returned: summaries.length, nextStart, complete,
        eventsPersisted: eventPersist.persisted,
        revisionsInserted: resultPersist.inserted,
        verified: resultPersist.verified
      });
      if (!complete) start = nextStart;
    }
    if (calls >= plan.summaryCallBudget) break;
  }

  return {
    calls, maxCalls, minimumRemaining, competitionId, seasons: normalizedSeasons,
    seasonsRequested: seasonIds.length, seasonsCompleted, eventsReceived, eventsPersisted,
    revisionsInserted, verifiedResults,
    complete: seasonsCompleted === seasonIds.length && eventsReceived > 0 &&
      verifiedResults > 0 && calls + plan.discoveryCalls <= maxCalls,
    seasonResults, completedAt: new Date(now).toISOString()
  };
}

async function main() {
  if (String(process.env.SPORTSBOOK_HISTORICAL_IMPORT_ENABLED || "").toLowerCase() !== "true") {
    throw new Error("Historical import is disabled; set SPORTSBOOK_HISTORICAL_IMPORT_ENABLED=true for an approved run");
  }
  const config = loadSoccerV4Config(process.env, { allowHistoricalImport: true });
  const seasonIds = approvedSeasonIds(process.env.SPORTSBOOK_HISTORICAL_SEASON_IDS);
  const maxCalls = positiveInteger("SPORTSBOOK_HISTORICAL_MAX_CALLS", process.env.SPORTSBOOK_HISTORICAL_MAX_CALLS ?? 10, 1, 10);
  const competitionId = "sr:competition:17";
  const minimumRemaining = positiveInteger(
    "SPORTSBOOK_HISTORICAL_MIN_REMAINING",
    process.env.SPORTSBOOK_HISTORICAL_MIN_REMAINING ?? config.resultsReserveCallsPer30Days,
    config.resultsReserveCallsPer30Days, config.maxCallsPer30Days - 1
  );
  if (minimumRemaining !== config.resultsReserveCallsPer30Days) {
    throw new Error("SPORTSBOOK_HISTORICAL_MIN_REMAINING must match the PostgreSQL authoritative Soccer safety floor");
  }

  await connectRedis();
  const ledger = createAuthoritativeQuotaLedger({ pool: quotaLedgerPool, cache: redis });
  await ledger.ensureAccount({
    accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider,
    providerProduct: "SOCCER_V4",
    budgetScope: "PROVIDER",
    quotaLimit: config.maxCallsPer30Days,
    safetyFloor: config.resultsReserveCallsPer30Days
  });
  const quotaHooks = createQuotaLedgerHooks({
    ledger,
    budgets: [{ accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider }],
    purposeDefault: "historical_bulk",
    waitForSlot: signal => waitForSoccerV4RequestSlot(redis, { signal })
  });
  const reportPreviousAttempt = async () => {
    let status = null;
    const rawStatus = await redis.get(IMPORT_STATUS_KEY);
    try { status = rawStatus ? JSON.parse(rawStatus) : null; } catch { status = null; }
    const details = {
      statusAvailable: Boolean(status),
      complete: status?.complete === true,
      seasonsCompleted: status?.seasonsCompleted ?? null,
      seasonsRequested: status?.seasonsRequested ?? null,
      eventsReceived: status?.eventsReceived ?? null,
      verifiedResults: status?.verifiedResults ?? null,
      calls: status?.calls ?? null,
      maxCalls: status?.maxCalls ?? null,
      minimumRemaining: status?.minimumRemaining ?? null
    };
    if (isHistoricalImportStatusComplete(status)) {
      logger.info("Soccer v4 historical import previously completed; duplicate run skipped", details);
      return true;
    }
    logger.error("Soccer v4 historical import has a prior incomplete or unverifiable attempt; worker startup held fail-closed", details);
    process.exitCode = 2;
    return false;
  };
  if (await redis.get(IMPORT_ATTEMPT_KEY)) {
    await reportPreviousAttempt();
    return;
  }
  const lockToken = randomUUID();
  const locked = await redis.set(IMPORT_LOCK_KEY, lockToken, { NX: true, PX: 30 * 60 * 1000 });
  if (!locked) throw new Error("SOCCER_V4_HISTORICAL_IMPORT_ALREADY_RUNNING");

  try {
    const claimed = await redis.set(IMPORT_ATTEMPT_KEY, lockToken, {
      NX: true, EX: 30 * 24 * 60 * 60
    });
    if (!claimed) {
      await reportPreviousAttempt();
      return;
    }
    const client = new SoccerV4Client(config, {
      requireQuota: true,
      cycleId: new Date().toISOString(),
      ...quotaHooks,
      beforeRequest: async (signal, request = {}) => {
        signal?.throwIfAborted();
        if (client.cycleCalls >= maxCalls) throw new Error("SOCCER_V4_HISTORICAL_CALL_BUDGET_EXHAUSTED");
        return quotaHooks.beforeRequest(signal, request);
      },
      onRateLimit: ({ retryAfter }) => applySoccerV4RateLimitCooldown(redis, retryAfter),
      onResponse: metadata => logger.info("Soccer v4 historical importer response", metadata)
    });
    try {
      const discovery = await client.getCompetitionSeasons(competitionId);
      const discoveredSeasons = discovery.body.seasons.filter(season =>
        season?.competition_id === competitionId && seasonIds.includes(season?.id)
      );
      if (discoveredSeasons.length !== seasonIds.length) {
        throw new Error("SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INCOMPLETE");
      }
      const status = await runHistoricalSoccerImport({
        config, client, redisClient: redis, seasonIds, seasonRecords: discoveredSeasons,
        maxCalls, minimumRemaining, competitionId
      });
      status.calls += 1;
      status.discovery = {
        competitionId,
        providerGeneratedAt: parseSoccerGeneratedAt(discovery.body.generated_at),
        seasonIds: discoveredSeasons.map(season => season.id)
      };
      await redis.set(IMPORT_STATUS_KEY, JSON.stringify(status), { EX: 30 * 24 * 60 * 60 });
      logger.info("Soccer v4 historical import finished", status);
      if (!isHistoricalImportStatusComplete(status)) process.exitCode = 2;
    } catch (error) {
      await redis.set(IMPORT_STATUS_KEY, JSON.stringify({
        complete: false, failed: true,
        errorCode: error?.code || "SOCCER_V4_HISTORICAL_IMPORT_FAILED",
        completedAt: new Date().toISOString()
      }), { EX: 30 * 24 * 60 * 60 }).catch(() => {});
      throw error;
    }
  } finally {
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", {
      keys: [IMPORT_LOCK_KEY], arguments: [lockToken]
    }).catch(() => {});
  }
}

const isMainModule = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMainModule) {
  main().catch(error => {
    logger.error("Soccer v4 historical import stopped safely", {
      code: error?.code || error?.message || "SOCCER_V4_HISTORICAL_IMPORT_FAILED"
    });
    process.exitCode = 1;
  }).finally(async () => {
    await closeRedis().catch(() => {});
    await closeDatabase().catch(() => {});
    await closeSportsbookDatabase().catch(() => {});
  });
}
