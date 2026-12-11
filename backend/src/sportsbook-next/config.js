import { FUTURE_MARKET_REFRESH_INTERVAL_MS, MARKET_DATE_CACHE_TTL_SECONDS } from "./market-date-cache.js";

const MINUTE = 60_000;

function requiredPositiveInteger(name, value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

export function loadSportsbookConfig(env = process.env) {
  const apiKey = String(env.SPORTRADAR_API_KEY || "").trim();
  if (!apiKey) throw new Error("SPORTRADAR_API_KEY is required");
  const accessLevel = String(env.SPORTRADAR_ACCESS_LEVEL || "trial").toLowerCase();
  if (!["trial", "production"].includes(accessLevel)) throw new Error("SPORTRADAR_ACCESS_LEVEL must be trial or production");
  if (env.SPORTRADAR_MAX_CALLS_PER_30_DAYS === undefined || env.SPORTRADAR_INITIAL_30_DAY_USAGE === undefined) {
    throw new Error("Sportradar requires explicit SPORTRADAR_MAX_CALLS_PER_30_DAYS and actual SPORTRADAR_INITIAL_30_DAY_USAGE");
  }
  if (String(env.SPORTRADAR_QUOTA_BASELINE_CONFIRMED || "").toLowerCase() !== "true") {
    throw new Error("Sportradar provider quota baseline is unconfirmed; set SPORTRADAR_QUOTA_BASELINE_CONFIRMED=true only after checking current provider usage");
  }
  const maxCallsPer30Days = requiredPositiveInteger("SPORTRADAR_MAX_CALLS_PER_30_DAYS", env.SPORTRADAR_MAX_CALLS_PER_30_DAYS);
  if (accessLevel === "trial" && maxCallsPer30Days > 800) {
    throw new Error("Trial internal budget must not exceed 800 calls per rolling 30 days; provider entitlement is account-specific");
  }
  const initialCallsUsed30Days = Number(env.SPORTRADAR_INITIAL_30_DAY_USAGE);
  if (!Number.isSafeInteger(initialCallsUsed30Days) || initialCallsUsed30Days < 0 || initialCallsUsed30Days > maxCallsPer30Days) {
    throw new Error("SPORTRADAR_INITIAL_30_DAY_USAGE must be an integer within the configured 30-day quota");
  }
  const pollMinutes = requiredPositiveInteger("SPORTSBOOK_POLL_MINUTES", env.SPORTSBOOK_POLL_MINUTES ?? 180);
  const targetEvents = requiredPositiveInteger("SPORTRADAR_TARGET_EVENTS", env.SPORTRADAR_TARGET_EVENTS ?? 50);
  const marketPageSize = requiredPositiveInteger("SPORTRADAR_MARKET_PAGE_SIZE", env.SPORTRADAR_MARKET_PAGE_SIZE ?? 50);
  // Every provider request is reserved against the rolling 30-day quota and
  // the strict per-cycle ceiling. If the ceiling prevents full pagination,
  // the cycle is incomplete and its snapshot is never published.
  // GASTERUS does not impose a rolling one-hour cap.
  const maxCallsPerHour = 0;
  // Event and odds snapshots use the complete paginated Daily Sport Event Markets feed.
  // Trial access has a lower request quota, not an automatic one-day data
  // restriction. Future dates are refreshed once per day by the worker and
  // their request cost is included in the rolling 30-day budget below.
  const daysAhead = Number(env.SPORTRADAR_DAYS_AHEAD ?? 3);
  if (!Number.isSafeInteger(daysAhead) || daysAhead < 0 || daysAhead > 14) {
    throw new Error("SPORTRADAR_DAYS_AHEAD must be an integer between 0 and 14");
  }
  const sportIds = String(env.SPORTRADAR_SPORT_IDS || "sr:sport:1").split(",").map(v => v.trim()).filter(Boolean);
  if (!sportIds.length || sportIds.some(id => !/^sr:sport:\d+$/.test(id))) throw new Error("SPORTRADAR_SPORT_IDS must be comma-separated Sportradar sport URNs");
  if (accessLevel === "trial" && sportIds.length !== 1) {
    throw new Error("Trial mode must track exactly one sport to protect the 30-day request budget");
  }
  const sportCount = sportIds.length;
  // One page per sport/date per configured market cycle is the minimum.
  // Additional pages are counted at runtime by the shared rolling quota guard.
  const marketPagesPerCycle = Math.ceil(targetEvents / marketPageSize);
  // One current-day feed is refreshed every poll. At most one future date
  // is refreshed in a cycle; all other future dates come from their complete
  // last-known-good Redis caches. Three calls remain available for coverage
  // discovery when its daily cache expires.
  const expectedMarketCallsPerCycle = marketPagesPerCycle * sportCount;
  const minimumCallsPerCycle = expectedMarketCallsPerCycle + 3;
  const maxCallsPerCycle = requiredPositiveInteger(
    "SPORTRADAR_MAX_CALLS_PER_CYCLE",
    env.SPORTRADAR_MAX_CALLS_PER_CYCLE ?? minimumCallsPerCycle
  );
  if (maxCallsPerCycle < minimumCallsPerCycle) {
    throw new Error(`SPORTRADAR_MAX_CALLS_PER_CYCLE must be at least ${minimumCallsPerCycle} for the configured target and discovery feeds`);
  }
  const marketCycles30Days = Math.ceil((30 * 24 * 60) / pollMinutes);
  // Current UTC date: every configured poll cycle. Future dates: one refresh
  // per date per day, scheduled one date at a time by the worker.
  const futureMarketRefreshes30Days = daysAhead * 30;
  const minimumMarketCalls30Days =
    (marketCycles30Days + futureMarketRefreshes30Days) * marketPagesPerCycle * sportCount;
  const minimumDiscoveryCalls30Days = 3 * 30;
  const minimumCalls30Days = minimumMarketCalls30Days + minimumDiscoveryCalls30Days;
  const betRevalidationCallsPer30Days = Number(env.SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS ?? 0);
  if (!Number.isSafeInteger(betRevalidationCallsPer30Days) || betRevalidationCallsPer30Days < 0 ||
      (String(env.SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED || "").toLowerCase() === "true" && betRevalidationCallsPer30Days < 1)) {
    throw new Error("SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS must be a positive integer when provider revalidation is enabled");
  }
  const availableCalls30Days = maxCallsPer30Days - initialCallsUsed30Days;
  if (availableCalls30Days < minimumCalls30Days + betRevalidationCallsPer30Days) {
    throw new Error(`Sportradar 30-day budget is insufficient: target ${targetEvents} events at page size ${marketPageSize} requires ${marketPagesPerCycle} pages; current-day refresh every ${pollMinutes} minutes plus ${daysAhead} future dates refreshed daily requires ${minimumMarketCalls30Days} market calls and ${minimumDiscoveryCalls30Days} discovery calls (total ${minimumCalls30Days}); provider revalidation reserve requires ${betRevalidationCallsPer30Days}, available ${availableCalls30Days}`);
  }
  const language = String(env.SPORTRADAR_LANGUAGE || "en").trim();
  const regularPackageType = String(env.SPORTRADAR_REGULAR_PACKAGE_TYPE || "row").trim().toLowerCase();
  if (!["us", "row"].includes(regularPackageType)) throw new Error("SPORTRADAR_REGULAR_PACKAGE_TYPE must be us or row");
  const regularOddsFormat = String(env.SPORTRADAR_REGULAR_ODDS_FORMAT || "eu").trim().toLowerCase();
  if (!["us", "uk", "eu"].includes(regularOddsFormat)) throw new Error("SPORTRADAR_REGULAR_ODDS_FORMAT must be us, uk, or eu");
  const regularAccessLevelValue = String(env.SPORTRADAR_REGULAR_ACCESS_LEVEL || accessLevel).trim().toLowerCase();
  if (!["trial", "production"].includes(regularAccessLevelValue)) {
    throw new Error("SPORTRADAR_REGULAR_ACCESS_LEVEL must be trial or production");
  }
  const regularAccessLevel = regularAccessLevelValue === "trial" ? "t" : "p";
  return Object.freeze({
    regularBaseUrl: `https://api.sportradar.com/oddscomparison-${regularPackageType}${regularAccessLevel}1/${language}/${regularOddsFormat}`,
    regularPackageType, regularOddsFormat,
    apiKey, accessLevel, language, sportIds, daysAhead,
    pollIntervalMs: pollMinutes * MINUTE,
    maxCallsPerHour, maxCallsPer30Days, initialCallsUsed30Days,
    targetEvents, marketPageSize, marketPagesPerCycle, maxCallsPerCycle, betRevalidationCallsPer30Days,
    minimumMarketCalls30Days, minimumDiscoveryCalls30Days, minimumCalls30Days,
    futureMarketRefreshIntervalMs: FUTURE_MARKET_REFRESH_INTERVAL_MS,
    marketDateCacheTtlSeconds: MARKET_DATE_CACHE_TTL_SECONDS,
    maxSnapshotAgeMs: pollMinutes * MINUTE * 2,
    prematchBaseUrl: `https://api.sportradar.com/oddscomparison-prematch/${accessLevel}/v2/${language}`,
    soccerBaseUrl: `https://api.sportradar.com/soccer/${accessLevel}/v4/${language}`,
    requestTimeoutMs: requiredPositiveInteger("SPORTRADAR_TIMEOUT_MS", env.SPORTRADAR_TIMEOUT_MS ?? 15_000)
  });
}


// Strict default-off switch: only exact "true" (case-insensitive) enables the worker.
export function isSportradarOddsEnabled(env = process.env) {
  const value = env?.SPORTRADAR_ODDS_ENABLED;
  return typeof value === "string" && value.toLowerCase() === "true";
}
