export const FUTURE_MARKET_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MARKET_DATE_CACHE_TTL_SECONDS = 8 * 24 * 60 * 60;

const CACHE_PREFIX = "sportsbook:next:market-date:v1:";

export function marketDateCacheKey(sportId, date) {
  if (typeof sportId !== "string" || !/^sr:sport:\\d+$/.test(sportId) ||
      typeof date !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) {
    throw new TypeError("SPORTRADAR_MARKET_DATE_CACHE_KEY_INVALID");
  }
  return `${CACHE_PREFIX}${sportId}:${date}`;
}

export function isUsableMarketDateCache(cache) {
  return Boolean(cache && typeof cache === "object" &&
    typeof cache.fetchedAt === "string" && Number.isFinite(Date.parse(cache.fetchedAt)) &&
    Array.isArray(cache.events) && cache.pagination?.complete === true);
}

/**
 * A single future date is refreshed per poll cycle. This keeps the current-day
 * feed cadence intact while spreading future-date calls across the rolling
 * quota. Missing dates are filled first; existing dates are refreshed oldest
 * first. A stale cache remains usable until a complete replacement is fetched.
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
