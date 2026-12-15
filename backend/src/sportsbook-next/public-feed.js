import { query } from "../db.js";
import { AppError } from "../errors.js";
import { FUTURE_MARKET_REFRESH_INTERVAL_MS } from "./market-date-cache.js";
import { isPlayableTwoWayOddsPair } from "./internal-odds-engine.js";

const MAX_SNAPSHOT_AGE_MS = 5 * 60 * 60 * 1000;
const MAX_PREMATCH_ODDS_AGE_MS = 4 * 60 * 60 * 1000;
const MAX_FUTURE_PREMATCH_ODDS_AGE_MS = FUTURE_MARKET_REFRESH_INTERVAL_MS + 30 * 60 * 1000;
const MAX_REGULAR_V1_BULK_AGE_MS = 78 * 60 * 60 * 1000;
const MAX_FUTURE_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function normalizeProviderMarketName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const SUPPORTED_SETTLEMENT_OUTCOMES = Object.freeze({
  SOCCER_1X2_3WAY: { rule: "SOCCER_1X2_3WAY", outcomes: ["HOME", "DRAW", "AWAY"] },
  SOCCER_ASIAN_HANDICAP_2WAY: { rule: "SOCCER_ASIAN_HANDICAP_2WAY", outcomes: ["HOME_HANDICAP", "AWAY_HANDICAP"] },
  SOCCER_TOTALS_2WAY: { rule: "SOCCER_TOTALS_2WAY", outcomes: ["OVER", "UNDER"] }
});

function isRemoved(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function isValidOdds(value) {
  const odds = Number(value);
  return Number.isFinite(odds) && odds > 1;
}

function hasCompetitionName(value) {
  return typeof value === "string" && value.trim().length > 0 &&
    value.trim() !== "Kompetisi belum tersedia";
}

export function mergeRegularV1CompetitionMetadata(existing, regularEvent) {
  const competition = hasCompetitionName(existing?.competition)
    ? existing.competition
    : hasCompetitionName(regularEvent?.competition)
      ? regularEvent.competition
      : "Kompetisi belum tersedia";
  const competitionId = existing?.competitionId || regularEvent?.competitionId || null;
  return { ...existing, competition, competitionId };
}

function parseFreshTimestamp(value, now, maxAgeMs = MAX_PREMATCH_ODDS_AGE_MS) {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value)) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const ageMs = now - timestamp;
  if (ageMs > maxAgeMs || ageMs < -MAX_FUTURE_TIMESTAMP_SKEW_MS) return null;
  return { timestamp, ageMs: Math.max(0, ageMs) };
}

function isCompleteMarketFeed(feed) {
  return Boolean(feed && typeof feed.sportId === "string" &&
    typeof feed.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(feed.date) &&
    feed.complete === true && Number.isSafeInteger(feed.pages) && feed.pages >= 1 &&
    Number.isSafeInteger(feed.returned) && feed.returned >= 0 &&
    (feed.maxResults == null ||
      (Number.isSafeInteger(feed.maxResults) && feed.maxResults >= 0 &&
       feed.maxResults === feed.returned)) &&
    typeof feed.fetchedAt === "string" && ISO_TIMESTAMP.test(feed.fetchedAt) &&
    Number.isFinite(Date.parse(feed.fetchedAt)));
}

function eventFeedFor(snapshot, event) {
  if (typeof event?.sportId !== "string" || typeof event?.marketFeedDate !== "string") return null;
  return snapshot.marketFeeds.find(feed =>
    feed.sportId === event.sportId && feed.date === event.marketFeedDate
  ) || null;
}

function projectMarket(market, event, now, maxOddsAgeMs) {
  // Current-day freshness allows the 210-minute bulk worker cadence plus 30 minutes.
  // Future-date caches follow their independent 24-hour refresh cadence plus 30 minutes.
  // This only permits adding a cached price to the slip; ticket creation still requires
  // synchronous live-provider revalidation and exact unchanged price matching.
  if (!market || market.live === true || isRemoved(market.removed) ||
      !Array.isArray(market.books)) return null;

  const isFutureFeedDate = typeof event?.marketFeedDate === "string" &&
    event.marketFeedDate > new Date(now).toISOString().slice(0, 10);
  const prematchMaxAgeMs = isFutureFeedDate
    ? MAX_FUTURE_PREMATCH_ODDS_AGE_MS : maxOddsAgeMs;
  const sourceMaxAgeMs = market.providerProduct === "oddscomparison-regular-v1"
    ? MAX_REGULAR_V1_BULK_AGE_MS : prematchMaxAgeMs;
  const marketTimestamp = market.marketSnapshotAt ?? event.marketSnapshotAt;
  const marketFresh = Boolean(parseFreshTimestamp(marketTimestamp, now, sourceMaxAgeMs));
  const marketProviderTimestamp = market.providerGeneratedAt ?? event.providerGeneratedAt;
  const providerFresh = market.providerTimestampRequired === true
    ? Boolean(marketProviderTimestamp && parseFreshTimestamp(marketProviderTimestamp, now, sourceMaxAgeMs))
    : marketProviderTimestamp == null
      ? true : Boolean(parseFreshTimestamp(marketProviderTimestamp, now, sourceMaxAgeMs));
  const freshForBetting = marketFresh && providerFresh &&
    market.providerGeneratedAtInvalid !== true && event.providerGeneratedAtInvalid !== true &&
    market.live === false;

  const books = market.books.flatMap(book => {
    if (!book || isRemoved(book.removed) || !Array.isArray(book.outcomes)) return [];
    const seenSelectionKeys = new Set();
    const outcomes = book.outcomes.filter(outcome => {
      if (!outcome || isRemoved(outcome.removed) || !isValidOdds(outcome.oddsDecimal)) return false;
      const selectionKey = typeof outcome.selectionKey === "string" && outcome.selectionKey
        ? outcome.selectionKey
        : [outcome.type ?? outcome.name ?? outcome.id ?? "unknown", outcome.line ?? ""].join("|");
      if (seenSelectionKeys.has(selectionKey)) return false;
      seenSelectionKeys.add(selectionKey);
      return true;
    });
    if (!outcomes.length) return [];
    const { removedOutcomes, ...visibleBook } = book;
    return [{ ...visibleBook, outcomes }];
  });
  if (!books.length) return null;
  const { removedBooks, ...visibleMarket } = market;
  return { ...visibleMarket, books, freshForBetting };
}

/**
 * Shared, read-only public/member projection of the worker-owned Redis snapshot.
 * It never calls Sportradar or writes Redis. Prematch prices older than their
 * current-day (240-minute) or future-date (24-hour 30-minute) refresh window,
 * removed, suspended, and unknown-live-state prices remain
 * display-only. Ticket creation separately revalidates every price live.
 */
export async function readPublicSportsbookSnapshot({
  redis, now = Date.now(), maxAgeMs = MAX_SNAPSHOT_AGE_MS,
  maxOddsAgeMs = MAX_PREMATCH_ODDS_AGE_MS, loadMappings = query,
  regularV1Enabled = String(process.env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true"
}) {
  let raw;
  try {
    raw = await redis.get("sportsbook:next:snapshot:v1");
  } catch {
    throw new AppError(503, "Feed sportsbook sementara tidak dapat dibaca.", "SPORTSBOOK_CACHE_UNAVAILABLE");
  }
  if (!raw) throw new AppError(503, "Feed sportsbook belum tersedia.", "SPORTSBOOK_FEED_UNAVAILABLE");

  let snapshot;
  try {
    snapshot = JSON.parse(raw);
  } catch {
    throw new AppError(503, "Snapshot sportsbook tidak valid.", "SPORTSBOOK_SNAPSHOT_INVALID");
  }

  const snapshotAge = parseFreshTimestamp(snapshot?.fetchedAt, now, maxAgeMs);
  if (!snapshotAge) {
    throw new AppError(503, "Snapshot sportsbook sudah kedaluwarsa atau timestamp tidak valid.", "SPORTSBOOK_FEED_STALE");
  }
  if (snapshot?.complete !== true || snapshot?.quotaLimited === true ||
      snapshot?.budgetLimited === true || snapshot?.truncated === true ||
      (Array.isArray(snapshot?.errors) && snapshot.errors.length > 0) ||
      !Array.isArray(snapshot?.events) || !Array.isArray(snapshot?.marketFeeds) ||
      snapshot.marketFeeds.length === 0 || !snapshot.marketFeeds.every(isCompleteMarketFeed)) {
    throw new AppError(503, "Snapshot sportsbook tidak lengkap atau metadata pagination tidak valid.", "SPORTSBOOK_FEED_INCOMPLETE");
  }

  let events = snapshot.events.flatMap(event => {
    const scheduledAt = Date.parse(String(event?.scheduled ?? ""));
    const eventStatus = String(event?.status ?? "").toLowerCase();
    if (!Number.isFinite(scheduledAt) || scheduledAt <= now ||
        !["not_started", "scheduled"].includes(eventStatus)) return [];

    const feed = eventFeedFor(snapshot, event);
    if (!feed) return [];
    const eventTimestamp = Date.parse(String(event.marketSnapshotAt ?? ""));
    const feedTimestamp = Date.parse(String(feed.fetchedAt ?? ""));
    if (!Number.isFinite(eventTimestamp) || !Number.isFinite(feedTimestamp) ||
        eventTimestamp !== feedTimestamp) return [];

    const markets = Array.isArray(event.markets)
      ? event.markets.flatMap(market => {
          const projected = projectMarket(market, event, now, maxOddsAgeMs);
          return projected ? [projected] : [];
        })
      : [];
    return markets.length ? [{ ...event, markets }] : [];
  });

  // Regular v1 uses its own complete snapshot and source namespace. It is
  // optional for FT availability: a Regular v1 cache fault never hides FT.
  let regularV1Raw = null;
  if (regularV1Enabled === true) {
    try {
      regularV1Raw = await redis.get("sportsbook:regular-v1:ht-snapshot:v1");
    } catch {
      regularV1Raw = null;
    }
  }
  if (regularV1Raw) {
    try {
      const statusRaw = await redis.get("sportsbook:regular-v1:status:v1").catch(() => null);
      let regularV1Status = null;
      try { regularV1Status = statusRaw ? JSON.parse(statusRaw) : null; } catch {}
      const regularV1HeartbeatAt = Date.parse(String(regularV1Status?.completedAt || ""));
      const regularV1WorkerReady = regularV1Status?.healthy === true &&
        regularV1Status?.complete === true &&
        Number.isFinite(regularV1HeartbeatAt) &&
        regularV1HeartbeatAt <= now + 60_000 &&
        now - regularV1HeartbeatAt <= MAX_REGULAR_V1_BULK_AGE_MS;
      const regularV1Snapshot = JSON.parse(regularV1Raw);
      const regularV1Age = parseFreshTimestamp(regularV1Snapshot?.fetchedAt, now, Math.max(maxAgeMs, MAX_REGULAR_V1_BULK_AGE_MS));
      const expectedDates = Array.from({ length: 4 }, (_, offset) =>
        new Date(now + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
      const completeHorizon = Array.isArray(regularV1Snapshot?.dates) &&
        regularV1Snapshot.dates.length === expectedDates.length &&
        regularV1Snapshot.dates.every((date, index) => date === expectedDates[index]) &&
        Array.isArray(regularV1Snapshot.pendingDates) &&
        regularV1Snapshot.pendingDates.length === 0;
      if (regularV1Snapshot?.complete === true && completeHorizon && regularV1Age &&
          regularV1Snapshot?.sportId === "sr:sport:1" &&
          Array.isArray(regularV1Snapshot.events)) {
        const byEventId = new Map(events.map(event => [event.id, event]));
        for (const regularEvent of regularV1Snapshot.events) {
          if (!/^sr:sport_event:\d+$/.test(String(regularEvent?.id || ""))) continue;
          const scheduledAt = Date.parse(String(regularEvent?.scheduled ?? ""));
          const status = String(regularEvent?.status ?? "").toLowerCase();
          if (!Number.isFinite(scheduledAt) || scheduledAt <= now ||
              !["not_started", "scheduled"].includes(status) ||
              !Array.isArray(regularEvent.markets)) continue;
          const regularMarketsByIdentity = new Map();
          for (const market of regularEvent.markets) {
            if (market?.id !== "102" ||
                market?.key !== "regular-v1:102|1x2_half_time" ||
                market?.name !== "1x2_half_time" ||
                market?.providerProduct !== "oddscomparison-regular-v1" ||
                market?.periodCode !== "HT") continue;
            const identity = [market.providerProduct, market.periodCode, market.id, market.key].join("|");
            if (!regularMarketsByIdentity.has(identity)) regularMarketsByIdentity.set(identity, market);
          }
          const regularMarkets = [...regularMarketsByIdentity.values()];
          if (regularMarkets.length !== 1) continue;
          const markets = regularMarkets.flatMap(market => {
            const projected = projectMarket(market, regularEvent, now, maxOddsAgeMs);
            return projected ? [{
              ...projected,
              sourceWorkerReady: regularV1WorkerReady,
              sourceEventScheduled: regularEvent.scheduled,
              sourceEventStatus: regularEvent.status,
              sourceEventStartTimeConfirmed: regularEvent.startTimeConfirmed,
              sourceEventReplacedBy: regularEvent.replacedBy ?? null
            }] : [];
          });
          if (!markets.length) continue;
          const existing = byEventId.get(regularEvent.id);
          if (!existing) {
            // Regular v1 may cover an HT event that has no matching FT odds feed.
            // Publish that event with HT markets instead of silently discarding its prices.
            byEventId.set(regularEvent.id,{ ...regularEvent, markets });
            continue;
          }
          if (existing.sportId !== regularEvent.sportId ||
              Date.parse(String(existing.scheduled || "")) !== scheduledAt) continue;
          byEventId.set(regularEvent.id, {
            ...mergeRegularV1CompetitionMetadata(existing, regularEvent),
            markets: [
              ...existing.markets.filter(market => market.providerProduct !== "oddscomparison-regular-v1"),
              ...markets
            ]
          });
        }
        events = [...byEventId.values()];
      }
    } catch {
      // Malformed Regular v1 cache is ignored; the independent FT snapshot remains usable.
    }
  }

  if (!events.length) {
    throw new AppError(503, "Belum ada pertandingan dengan odds prematch yang masih segar.", "SPORTSBOOK_ODDS_UNAVAILABLE");
  }

  // A fresh display price is not automatically selectable: settlement mapping
  // must be an exact, operator-approved mapping.
  let mappingRows = [];
  let bettingMappingsAvailable = false;
  try {
    const mapped = await loadMappings(`
      SELECT pm.provider_product,pm.sport_id,pm.provider_market_id,pm.provider_market_name,pm.period_code,
             COALESCE(pm.provider_definition->>'specifiers','') AS specifiers,
             pm.outcomes,pm.market_code,catalog.settlement_rule
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code=pm.market_code AND catalog.enabled=TRUE
      WHERE pm.provider_product IN ('oddscomparison-prematch-v2','oddscomparison-regular-v1')
        AND pm.sport_id='sr:sport:1'
        AND ((pm.provider_product='oddscomparison-prematch-v2' AND pm.period_code='FT')
          OR (pm.provider_product='oddscomparison-regular-v1' AND pm.period_code='HT'))
        AND pm.mapping_status='VERIFIED'
        AND pm.enabled=TRUE
        AND pm.market_code IN ('SOCCER_1X2_3WAY','SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')
        AND catalog.settlement_rule IN ('SOCCER_1X2_3WAY','SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')
    `);
    mappingRows = mapped.rows;
    bettingMappingsAvailable = true;
  } catch {
    // Never turn a feed/schema outage into permission to bet.
    bettingMappingsAvailable = false;
  }

  const projectedEvents = events.map(event => {
    const eventBettable = event.startTimeConfirmed === true && !event.replacedBy;
    return {
      ...event,
      markets: event.markets.map(market => {
        const specifiers = typeof market.specifiers === "string" ? market.specifiers : "";
        const providerProduct = market.providerProduct || "oddscomparison-prematch-v2";
        const periodCode = market.periodCode || "FT";
        const matches = mappingRows.filter(row =>
          row.sport_id === event.sportId &&
          (row.provider_product || "oddscomparison-prematch-v2") === providerProduct &&
          row.period_code === periodCode &&
          row.provider_market_id === market.id &&
          normalizeProviderMarketName(row.provider_market_name) === normalizeProviderMarketName(market.name) &&
          row.specifiers === specifiers
        );
        const candidate = matches.length === 1 ? matches[0] : null;
        const contract = candidate ? SUPPORTED_SETTLEMENT_OUTCOMES[candidate.market_code] : null;
        const mapping = contract && contract.rule === candidate.settlement_rule ? candidate : null;
        const outcomeMap = mapping?.outcomes && typeof mapping.outcomes === "object" ? mapping.outcomes : {};
        const sourceEventBettable = providerProduct === "oddscomparison-regular-v1"
          ? market.sourceEventStartTimeConfirmed === true &&
            !market.sourceEventReplacedBy &&
            String(market.sourceEventStatus || "").toLowerCase() === "not_started" &&
            Date.parse(String(market.sourceEventScheduled || "")) > now
          : eventBettable;
        const books = market.books.map(book => {
          const twoWayPlayable = !mapping || isPlayableTwoWayOddsPair(mapping.market_code,
            book.outcomes.map(outcome => ({
              key:String(outcomeMap[String(outcome.type || "").toUpperCase()] || "").toUpperCase(),
              oddsDecimal:outcome.oddsDecimal
            })));
          return {
            ...book,
            outcomes: book.outcomes.map(outcome => {
              const outcomeCode = String(outcomeMap[String(outcome.type || "").toUpperCase()] || "").toUpperCase();
              return {
                ...outcome,
                bettable: Boolean(sourceEventBettable &&
                  (providerProduct !== "oddscomparison-regular-v1" || market.sourceWorkerReady === true) &&
                  market.freshForBetting === true && mapping && market.live === false &&
                  contract.outcomes.includes(outcomeCode) &&
                  (["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"].includes(mapping.market_code)
                    ? twoWayPlayable : true))
              };
            })
          };
        });
        return {
          ...market,
          periodCode: mapping?.period_code ?? market.periodCode ?? null,
          marketCode: mapping?.market_code ?? null,
          bettable: sourceEventBettable &&
            (providerProduct !== "oddscomparison-regular-v1" || market.sourceWorkerReady === true) &&
            market.freshForBetting === true && market.live === false && books.some(book =>
              book.outcomes.some(outcome => outcome.bettable === true)
            ),
          books
        };
      })
    };
  });

  const eventCount = projectedEvents.length;
  const marketCount = projectedEvents.reduce((sum, event) => sum + event.markets.length, 0);
  const outcomeCount = projectedEvents.reduce((sum, event) =>
    sum + event.markets.reduce((marketSum, market) =>
      marketSum + market.books.reduce((bookSum, book) => bookSum + book.outcomes.length, 0), 0), 0);
  const hasBettableSelection = projectedEvents.some(event =>
    event.markets.some(market => market.books.some(book =>
      book.outcomes.some(outcome => outcome.bettable === true)
    ))
  );

  return {
    ...snapshot,
    events: projectedEvents,
    ageMs: snapshotAge.ageMs,
    eventCount,
    marketCount,
    outcomeCount,
    bettingMappingsAvailable,
    betAcceptanceEnabled: snapshot.complete === true && bettingMappingsAvailable && hasBettableSelection
  };
}
