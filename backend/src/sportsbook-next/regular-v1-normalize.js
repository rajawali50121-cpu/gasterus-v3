import { normalizeSportEventId } from "./results.js";

const OUTCOME_TYPES = new Set(["home", "draw", "away"]);
const MARKET_ID = 102;
const MARKET_NAME = "1x2_half_time";
const PROVIDER_PRODUCT = "oddscomparison-regular-v1";
const MARKET_KEY = "regular-v1:102|1x2_half_time";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOT_AGE_MS = 78 * 60 * 60 * 1000;

function validTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function isRemoved(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function regularV1MarketArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) return [value];
  throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
}

function adaptRegularV1EventItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SHAPE_INVALID");
  }
  const hasWrappedMarkets = Object.hasOwn(item, "sport_event_markets");
  if (hasWrappedMarkets && Object.hasOwn(item, "markets")) {
    throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
  }
  let marketValue;
  if (hasWrappedMarkets) {
    const wrapper = item.sport_event_markets;
    if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper) ||
        !Object.hasOwn(wrapper, "markets")) {
      throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
    }
    marketValue = wrapper.markets;
  } else {
    marketValue = item.markets;
  }
  return {
    sport_event: item.sport_event ?? item,
    sport_event_context: item.sport_event_context ?? null,
    markets: regularV1MarketArray(marketValue)
  };
}

function normalizeRegularV1Event(item, { sportId, date, feedGeneratedAt = null, fetchedAt }) {
  const event = item?.sport_event ?? item;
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
  const context = item.sport_event_context ?? event.sport_event_context ?? {};
  const competition = context.competition ?? item.competition ?? event.competition ?? null;
  const tournament = event.tournament ?? item.tournament ?? null;
  const category = context.category ?? item.category ?? event.category ?? null;
  const competitionName = typeof competition?.name === "string" && competition.name.trim()
    ? competition.name.trim()
    : typeof tournament?.name === "string" && tournament.name.trim() ? tournament.name.trim() : null;
  const categoryName = typeof category?.name === "string" && category.name.trim() ? category.name.trim() : null;
  const competitionLabel = competitionName && categoryName &&
    competitionName.toLocaleLowerCase() !== categoryName.toLocaleLowerCase()
    ? `${categoryName} · ${competitionName}`
    : competitionName ?? categoryName ?? "Kompetisi belum tersedia";
  const status = typeof event.status === "string" ? event.status.toLowerCase() : "unknown";
  const startTimeConfirmed = event.start_time_tbd === false;
  const replacedBy = event.replaced_by == null ? null : normalizeSportEventId(event.replaced_by);
  if (event.replaced_by != null && !replacedBy) {
    throw new Error("SPORTRADAR_REGULAR_V1_REPLACED_BY_INVALID");
  }

  const markets = item.markets.filter(market =>
    market?.odds_type_id === MARKET_ID && market?.name === MARKET_NAME && !isRemoved(market?.removed)
  )
    .map(market => {
      if (!Array.isArray(market.books)) throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
      const updatedAt = validTimestamp(market.last_updated);
      const generatedAt = validTimestamp(feedGeneratedAt);
      // Trial payloads may omit market.last_updated. Ticket-time freshness is
      // bounded by response-level generated_at, never local receipt time.
      const providerTimestamp = generatedAt;
      const timestampInvalid = !generatedAt;
      const books = market.books.flatMap(book => {
        if (!book?.id || isRemoved(book.removed)) return [];
        if (!Array.isArray(book.outcomes)) throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
        const outcomes = [];
        const seen = new Set();
        for (const outcome of book.outcomes) {
          if (isRemoved(outcome?.removed)) continue;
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
        providerTimestampSource:"response.generated_at",
        providerGeneratedAtInvalid:timestampInvalid, lastUpdated:updatedAt,
        responseGeneratedAt:generatedAt,
        live: status === "not_started" && startTimeConfirmed ? false : true,
        marketSnapshotAt:fetchedAt, specifiers:"", books
      };
    }).filter(market => market.books.length > 0);

  return {
    id:eventId, sportId,
    competitionId:competition?.id ?? tournament?.id ?? null, competition:competitionLabel,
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
  return payload.sport_events.map(item => normalizeRegularV1Event(adaptRegularV1EventItem(item), {
    sportId, date, feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  }));
}

export function normalizeRegularV1SportEventMarkets(payload, fetchedAt = new Date().toISOString()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !payload.sport_event || typeof payload.sport_event !== "object" || Array.isArray(payload.sport_event)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_MARKETS_SHAPE_INVALID");
  }
  let adapted;
  try {
    adapted = adaptRegularV1EventItem(payload);
  } catch (error) {
    if (error instanceof Error && /^SPORTRADAR_REGULAR_V1_[A-Z0-9_]+$/.test(error.message)) throw error;
    throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
  }
  const scheduled = adapted.sport_event.scheduled;
  const eventDate = typeof scheduled === "string" ? scheduled.slice(0,10) : "";
  return normalizeRegularV1Event(adapted, {
    sportId:"sr:sport:1", date:eventDate,
    feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  });
}

export function buildRegularV1AggregateSnapshot({ sportId, daysAhead = 3, caches, now = Date.now() }) {
  if (sportId !== "sr:sport:1" || daysAhead !== 3 || !Array.isArray(caches) || !Number.isFinite(now)) {
    throw new TypeError("SPORTRADAR_REGULAR_V1_AGGREGATE_SCOPE_INVALID");
  }
  const expectedDates = Array.from({ length: daysAhead + 1 }, (_, offset) =>
    new Date(now + offset * DAY_MS).toISOString().slice(0, 10));
  const byDate = new Map();
  for (const cache of caches) {
    if (!cache || byDate.has(cache.date)) throw new Error("SPORTRADAR_REGULAR_V1_DATE_CACHE_DUPLICATE");
    const fetchedAtMs = Date.parse(String(cache.fetchedAt || ""));
    if (cache.complete !== true || cache.persisted !== true || cache.pagination?.complete !== true ||
        !Array.isArray(cache.events) || !Number.isFinite(fetchedAtMs) ||
        fetchedAtMs > now + 60_000 || now - fetchedAtMs > MAX_SNAPSHOT_AGE_MS) {
      throw new Error("SPORTRADAR_REGULAR_V1_DATE_CACHE_INVALID");
    }
    byDate.set(cache.date, cache);
  }
  if (expectedDates.some(date => !byDate.has(date)) || byDate.size !== expectedDates.length) {
    throw new Error("SPORTRADAR_REGULAR_V1_AGGREGATE_INCOMPLETE");
  }
  const events = new Map();
  for (const date of expectedDates) {
    for (const event of byDate.get(date).events) {
      if (!event || !/^sr:sport_event:\d+$/.test(String(event.id || "")) ||
          event.sportId !== sportId || event.marketFeedDate !== date) {
        throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SCOPE_INVALID");
      }
      events.set(event.id, event);
    }
  }
  return {
    provider: "sportradar-odds-comparison-regular-v1",
    sportId,
    complete: true,
    fetchedAt: new Date(now).toISOString(),
    dates: expectedDates,
    pendingDates: [],
    events: [...events.values()]
  };
}

export const __regularV1Normalize = {
  MARKET_ID, MARKET_NAME, MARKET_KEY, PROVIDER_PRODUCT, validTimestamp, MAX_SNAPSHOT_AGE_MS
};
