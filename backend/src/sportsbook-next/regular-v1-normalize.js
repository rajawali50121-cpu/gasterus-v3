import { normalizeSportEventId } from "./results.js";

const OUTCOME_TYPES = new Set(["home", "draw", "away"]);
const MARKET_ID = 102;
const MARKET_NAME = "1x2_half_time";
const PROVIDER_PRODUCT = "oddscomparison-regular-v1";
const MARKET_KEY = "regular-v1:102|1x2_half_time";

function validTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function isRemoved(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function normalizeRegularV1Event(item, { sportId, date, feedGeneratedAt = null, fetchedAt }) {
  const event = item?.sport_event;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SHAPE_INVALID");
  }
  const eventId = normalizeSportEventId(event.id);
  if (!eventId) throw new Error("SPORTRADAR_REGULAR_V1_EVENT_ID_INVALID");
  const scheduled = typeof event.scheduled === "string" && Number.isFinite(Date.parse(event.scheduled))
    ? new Date(event.scheduled).toISOString() : null;
  if (!scheduled) throw new Error("SPORTRADAR_REGULAR_V1_SCHEDULE_INVALID");
  if (!Array.isArray(item.markets)) throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");

  const competitors = Array.isArray(event.competitors) ? event.competitors : [];
  const home = competitors.find(value => value?.qualifier === "home");
  const away = competitors.find(value => value?.qualifier === "away");
  const competition = item.sport_event_context?.competition ?? event.tournament ?? null;
  const status = typeof event.status === "string" ? event.status.toLowerCase() : "unknown";
  const startTimeConfirmed = event.start_time_tbd === false;
  const replacedBy = event.replaced_by == null ? null : normalizeSportEventId(event.replaced_by);
  if (event.replaced_by != null && !replacedBy) {
    throw new Error("SPORTRADAR_REGULAR_V1_REPLACED_BY_INVALID");
  }

  const markets = item.markets.filter(market => market?.odds_type_id === MARKET_ID && market?.name === MARKET_NAME)
    .map(market => {
      if (!Array.isArray(market.books)) throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
      const updatedAt = validTimestamp(market.last_updated);
      const generatedAt = validTimestamp(feedGeneratedAt);
      // generated_at describes response generation, not the market price's
      // last update. It must never be substituted for last_updated.
      const providerTimestamp = updatedAt;
      const timestampInvalid = market.last_updated != null && !updatedAt;
      const books = market.books.flatMap(book => {
        if (!book?.id || isRemoved(book.removed)) return [];
        if (!Array.isArray(book.outcomes)) throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
        const outcomes = [];
        const seen = new Set();
        for (const outcome of book.outcomes) {
          const type = typeof outcome?.type === "string" ? outcome.type.toLowerCase() : "";
          const fieldId = Number(outcome?.odds_field_id);
          const odds = Number(outcome?.odds);
          if (!OUTCOME_TYPES.has(type) || !Number.isSafeInteger(fieldId) ||
              !Number.isFinite(odds) || odds <= 1 || seen.has(type)) continue;
          seen.add(type);
          outcomes.push({
            id: String(fieldId), type, name: outcome.name ?? type,
            fieldId: String(fieldId),
            selectionKey: "field:" + fieldId + "|" + type,
            oddsDecimal: odds,
            openingOddsDecimal: outcome.opening_odds == null || !Number.isFinite(Number(outcome.opening_odds))
              ? null : Number(outcome.opening_odds),
            line: null, removed: false
          });
        }
        return seen.size === 3 ? [{ id:book.id, name:book.name ?? null, removed:false, outcomes }] : [];
      });
      return {
        id: String(MARKET_ID), key: MARKET_KEY, name: MARKET_NAME,
        providerProduct: PROVIDER_PRODUCT, periodCode:"HT", providerMarketId:String(MARKET_ID),
        providerTimestampRequired:true, providerGeneratedAt:providerTimestamp,
        providerGeneratedAtInvalid:timestampInvalid, lastUpdated:updatedAt,
        responseGeneratedAt:generatedAt,
        live: status === "not_started" && startTimeConfirmed ? false : true,
        marketSnapshotAt:fetchedAt, specifiers:"", books
      };
    }).filter(market => market.books.length > 0);

  return {
    id:eventId, sportId,
    competitionId:competition?.id ?? null, competition:competition?.name ?? null,
    scheduled, status, startTimeConfirmed,
    replacedBy,
    home:home?.name ?? null, away:away?.name ?? null,
    marketFeedDate:date, marketSnapshotAt:fetchedAt,
    feedGeneratedAt:validTimestamp(feedGeneratedAt), providerProduct:PROVIDER_PRODUCT, markets
  };
}

/**
 * Strict Regular v1 parser. Only the documented sport_events root and
 * nested sport_event + markets shape are accepted; no Prematch v2 fallback.
 */
export function normalizeRegularV1DailySchedule(payload, sportId, date, fetchedAt = new Date().toISOString()) {
  if (sportId !== "sr:sport:1" || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    throw new TypeError("SPORTRADAR_REGULAR_V1_SCOPE_INVALID");
  }
  if (!payload || !Array.isArray(payload.sport_events)) {
    throw new Error("SPORTRADAR_REGULAR_V1_DAILY_SCHEDULE_SHAPE_INVALID");
  }
  return payload.sport_events.map(item => normalizeRegularV1Event(item, {
    sportId, date, feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  }));
}

export function normalizeRegularV1SportEventMarkets(payload, fetchedAt = new Date().toISOString()) {
  if (!payload || !payload.sport_event || !Array.isArray(payload.markets)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_MARKETS_SHAPE_INVALID");
  }
  const scheduled = payload.sport_event.scheduled;
  const eventDate = typeof scheduled === "string" ? scheduled.slice(0,10) : "";
  return normalizeRegularV1Event({
    sport_event:payload.sport_event,
    sport_event_context:payload.sport_event_context,
    markets:payload.markets
  }, {
    sportId:"sr:sport:1", date:eventDate,
    feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  });
}

export const __regularV1Normalize = { MARKET_ID, MARKET_NAME, MARKET_KEY, PROVIDER_PRODUCT, validTimestamp };
