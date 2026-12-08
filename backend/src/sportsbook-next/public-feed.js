import { query } from "../db.js";
import { AppError } from "../errors.js";

const MAX_SNAPSHOT_AGE_MS = 5 * 60 * 60 * 1000;
const MAX_PREMATCH_ODDS_AGE_MS = 3 * 60 * 60 * 1000;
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
  // Selection freshness follows the 180-minute bulk worker cadence. This only
  // permits adding a cached price to the slip; ticket creation still requires
  // synchronous live-provider revalidation and exact unchanged price matching.
  if (!market || market.live === true || isRemoved(market.removed) ||
      !Array.isArray(market.books)) return null;

  const marketTimestamp = market.marketSnapshotAt ?? event.marketSnapshotAt;
  const marketFresh = Boolean(parseFreshTimestamp(marketTimestamp, now, maxOddsAgeMs));
  const marketProviderTimestamp = market.providerGeneratedAt ?? event.providerGeneratedAt;
  const providerFresh = marketProviderTimestamp == null
    ? true : Boolean(parseFreshTimestamp(marketProviderTimestamp, now, maxOddsAgeMs));
  const freshForBetting = marketFresh && providerFresh &&
    market.providerGeneratedAtInvalid !== true && event.providerGeneratedAtInvalid !== true &&
    market.live === false;

  const books = market.books.flatMap(book => {
    if (!book || isRemoved(book.removed) || !Array.isArray(book.outcomes)) return [];
    const outcomes = book.outcomes.filter(outcome =>
      outcome && !isRemoved(outcome.removed) && isValidOdds(outcome.oddsDecimal)
    );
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
 * It never calls Sportradar or writes Redis. Prices older than the 180-minute
 * polling window, removed, suspended, and unknown-live-state prices remain
 * display-only. Ticket creation separately revalidates every price live.
 */
export async function readPublicSportsbookSnapshot({
  redis, now = Date.now(), maxAgeMs = MAX_SNAPSHOT_AGE_MS,
  maxOddsAgeMs = MAX_PREMATCH_ODDS_AGE_MS, loadMappings = query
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

  const events = snapshot.events.flatMap(event => {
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

  if (!events.length) {
    throw new AppError(503, "Belum ada pertandingan dengan odds prematch yang masih segar.", "SPORTSBOOK_ODDS_UNAVAILABLE");
  }

  // A fresh display price is not automatically selectable: settlement mapping
  // must be an exact, operator-approved mapping.
  let mappingRows = [];
  let bettingMappingsAvailable = false;
  try {
    const mapped = await loadMappings(`
      SELECT pm.sport_id,pm.provider_market_id,pm.provider_market_name,pm.period_code,
             COALESCE(pm.provider_definition->>'specifiers','') AS specifiers,
             pm.outcomes,pm.market_code,catalog.settlement_rule
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code=pm.market_code AND catalog.enabled=TRUE
      WHERE pm.provider_product='oddscomparison-prematch-v2'
        AND pm.sport_id='sr:sport:1'
        AND pm.period_code IN ('FT','HT')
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
        const matches = mappingRows.filter(row =>
          row.sport_id === event.sportId &&
          ["FT", "HT"].includes(row.period_code) &&
          row.provider_market_id === market.id &&
          (row.period_code === "HT" || normalizeProviderMarketName(row.provider_market_name) === normalizeProviderMarketName(market.name)) &&
          row.specifiers === specifiers
        );
        const candidate = matches.length === 1 ? matches[0] : null;
        const contract = candidate ? SUPPORTED_SETTLEMENT_OUTCOMES[candidate.market_code] : null;
        const mapping = contract && contract.rule === candidate.settlement_rule ? candidate : null;
        const outcomeMap = mapping?.outcomes && typeof mapping.outcomes === "object" ? mapping.outcomes : {};
        const books = market.books.map(book => ({
          ...book,
          outcomes: book.outcomes.map(outcome => {
            const outcomeCode = String(outcomeMap[String(outcome.type || "").toUpperCase()] || "").toUpperCase();
            return {
              ...outcome,
              bettable: Boolean(eventBettable && market.freshForBetting === true &&
                mapping && market.live === false && contract.outcomes.includes(outcomeCode))
            };
          })
        }));
        return {
          ...market,
          periodCode: mapping?.period_code ?? null,
          marketCode: mapping?.market_code ?? null,
          bettable: eventBettable && market.freshForBetting === true &&
            market.live === false && books.some(book =>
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
