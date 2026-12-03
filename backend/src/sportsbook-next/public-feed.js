import { query } from "../db.js";
import { isRemoved } from "./normalize.js";
import { AppError } from "../errors.js";

const MAX_SNAPSHOT_AGE_MS = 5 * 60 * 60 * 1000;
const SUPPORTED_SETTLEMENT_OUTCOMES = Object.freeze({
  SOCCER_1X2_3WAY: { rule: "SOCCER_1X2_3WAY", outcomes: ["HOME", "DRAW", "AWAY"] },
  SOCCER_ASIAN_HANDICAP_2WAY: { rule: "SOCCER_ASIAN_HANDICAP_2WAY", outcomes: ["HOME_HANDICAP", "AWAY_HANDICAP"] },
  SOCCER_TOTALS_2WAY: { rule: "SOCCER_TOTALS_2WAY", outcomes: ["OVER", "UNDER"] }
});

function hasValidOdds(market) {
  if (isRemoved(market?.removed) || market?.live === true || !Array.isArray(market?.books)) return false;
  return market.books.some(book =>
    !isRemoved(book?.removed) && Array.isArray(book?.outcomes) && book.outcomes.some(outcome => {
      const odds = Number(outcome?.oddsDecimal);
      return !isRemoved(outcome?.removed) && Number.isFinite(odds) && odds > 1;
    })
  );
}

/**
 * Read-only public projection of the worker-owned Redis snapshot.
 * This function never calls the Sportradar provider or writes to Redis.
 */
export async function readPublicSportsbookSnapshot({
  redis, now = Date.now(), maxAgeMs = MAX_SNAPSHOT_AGE_MS,
  loadMappings = query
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

  const fetchedAt = Date.parse(snapshot?.fetchedAt || "");
  const ageMs = Number.isFinite(fetchedAt) ? Math.max(0, now - fetchedAt) : NaN;
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs) {
    throw new AppError(503, "Snapshot sportsbook sudah kedaluwarsa.", "SPORTSBOOK_FEED_STALE");
  }
  if (
    snapshot?.complete !== true ||
    snapshot?.quotaLimited === true ||
    snapshot?.budgetLimited === true ||
    snapshot?.truncated === true ||
    (Array.isArray(snapshot?.errors) && snapshot.errors.length > 0) ||
    !Array.isArray(snapshot?.events)
  ) {
    throw new AppError(503, "Snapshot sportsbook tidak lengkap.", "SPORTSBOOK_FEED_INCOMPLETE");
  }

  const events = snapshot.events.flatMap(event => {
    const scheduledAt = Date.parse(String(event?.scheduled ?? ""));
    const eventStatus = String(event?.status ?? "").toLowerCase();
    if (!Number.isFinite(scheduledAt) || scheduledAt <= now ||
        !["not_started", "scheduled"].includes(eventStatus)) return [];
    const markets = Array.isArray(event?.markets) ? event.markets.filter(hasValidOdds) : [];
    return markets.length ? [{ ...event, markets }] : [];
  });
  if (!events.length) {
    throw new AppError(503, "Belum ada pertandingan dengan market berodds pada snapshot terakhir.", "SPORTSBOOK_ODDS_UNAVAILABLE");
  }

  // Selectability depends on an exact, operator-approved settlement mapping
  // and a prematch market. Daily Schedules timestamps are not a bet gate:
  // this worker's active feed is Daily Sport Event Markets.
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
        AND pm.period_code='FT'
        AND pm.mapping_status='VERIFIED'
        AND pm.enabled=TRUE
        AND pm.market_code IN ('SOCCER_1X2_3WAY','SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')
        AND catalog.settlement_rule IN ('SOCCER_1X2_3WAY','SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')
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
          row.period_code === "FT" &&
          row.provider_market_id === market.id &&
          row.provider_market_name === market.name &&
          row.specifiers === specifiers
        );
        const candidate = matches.length === 1 ? matches[0] : null;
        const contract = candidate ? SUPPORTED_SETTLEMENT_OUTCOMES[candidate.market_code] : null;
        const mapping = contract && contract.rule === candidate.settlement_rule ? candidate : null;
        const outcomeMap = mapping?.outcomes && typeof mapping.outcomes === "object" ? mapping.outcomes : {};
        // Defend against an older or externally seeded snapshot which still
        // contains removed market children: a removed book/outcome is not selectable.
        const books = market.books
          .filter(book => !isRemoved(book?.removed))
          .map(book => ({
            ...book,
            outcomes: book.outcomes
              .filter(outcome => !isRemoved(outcome?.removed))
              .map(outcome => {
                const outcomeCode = String(outcomeMap[String(outcome.type || "").toUpperCase()] || "").toUpperCase();
                return {
                  ...outcome,
                  bettable: Boolean(eventBettable && mapping && !market.live && contract.outcomes.includes(outcomeCode))
                };
              })
          }));
        return {
          ...market,
          bettable: eventBettable && !market.live && books.some(book => book.outcomes.some(outcome => outcome.bettable)),
          books
        };
      })
    };
  });

  const hasBettableSelection = projectedEvents.some(event =>
    event.markets.some(market => market.books.some(book =>
      book.outcomes.some(outcome => outcome.bettable === true)
    ))
  );
  return {
    ...snapshot, events: projectedEvents, ageMs, bettingMappingsAvailable,
    betAcceptanceEnabled: snapshot.complete === true && bettingMappingsAvailable &&
      hasBettableSelection
  };
}
