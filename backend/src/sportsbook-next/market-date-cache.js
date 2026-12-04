export const FUTURE_MARKET_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MARKET_DATE_CACHE_TTL_SECONDS = 8 * 24 * 60 * 60;

const CACHE_PREFIX = "sportsbook:next:market-date:v1:";
const ISO_TIMESTAMP = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$/;

export function marketDateCacheKey(sportId, date) {
  if (typeof sportId !== "string" || !/^sr:sport:\\d+$/.test(sportId) ||
      typeof date !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) {
    throw new TypeError("SPORTRADAR_MARKET_DATE_CACHE_KEY_INVALID");
  }
  return `${CACHE_PREFIX}${sportId}:${date}`;
}

export function isUsableMarketDateCache(cache) {
  if (!cache || typeof cache !== "object" ||
      typeof cache.sportId !== "string" || !/^sr:sport:\\d+$/.test(cache.sportId) ||
      typeof cache.date !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(cache.date) ||
      typeof cache.fetchedAt !== "string" || !ISO_TIMESTAMP.test(cache.fetchedAt) ||
      !Number.isFinite(Date.parse(cache.fetchedAt)) || !Array.isArray(cache.events)) return false;

  const pagination = cache.pagination;
  if (!pagination || pagination.complete !== true ||
      !Number.isSafeInteger(pagination.pages) || pagination.pages < 1 ||
      !Number.isSafeInteger(pagination.received) || pagination.received < 0 ||
      pagination.received !== cache.events.length ||
      (pagination.total != null &&
        (!Number.isSafeInteger(pagination.total) || pagination.total < 0 ||
         pagination.total !== pagination.received))) return false;

  const fetchedAt = Date.parse(cache.fetchedAt);
  return cache.events.every(event =>
    event && typeof event === "object" &&
    event.sportId === cache.sportId &&
    event.marketFeedDate === cache.date &&
    typeof event.marketSnapshotAt === "string" &&
    ISO_TIMESTAMP.test(event.marketSnapshotAt) &&
    Date.parse(event.marketSnapshotAt) === fetchedAt
  );
}

/**
 * A single future date is refreshed per poll cycle. Missing dates are filled
 * first; existing dates are refreshed oldest first. A stale but internally
 * consistent cache remains available for display filtering until replaced.
 */
export function selectFutureMarketRefreshCandidate(
  candidates,
  nowMs = Date.now(),
  refreshIntervalMs = FUTURE_MARKET_REFRESH_INTERVAL_MS
) {
  if (!Array.isArray(candidates) || !Number.isFinite(nowMs) ||
      !Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs < 1) {
    throw new TypeError("SPORTRADAR_FUTURE_MARKET_SCHEDULE_INVALID");
  }
  const due = candidates.filter(candidate => {
    if (!candidate || typeof candidate.sportId !== "string" ||
        typeof candidate.date !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(candidate.date)) return false;
    if (!isUsableMarketDateCache(candidate.cache)) return true;
    return nowMs - Date.parse(candidate.cache.fetchedAt) >= refreshIntervalMs;
  });
  due.sort((a, b) => {
    const aAt = isUsableMarketDateCache(a.cache) ? Date.parse(a.cache.fetchedAt) : Number.NEGATIVE_INFINITY;
    const bAt = isUsableMarketDateCache(b.cache) ? Date.parse(b.cache.fetchedAt) : Number.NEGATIVE_INFINITY;
    return aAt - bAt || a.date.localeCompare(b.date) || a.sportId.localeCompare(b.sportId);
  });
  return due[0] || null;
}
