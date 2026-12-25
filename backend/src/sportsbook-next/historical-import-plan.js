export function validateHistoricalImportPlan({
  config, seasonIds, maxCalls = 50, minimumRemaining = 200
} = {}) {
  if (!config?.enabled) throw new Error("SOCCER_V4_DISABLED");
  if (!Array.isArray(seasonIds) || !seasonIds.length || seasonIds.length > 250 ||
      seasonIds.some(value => typeof value !== "string" || !/^sr:season:\d+$/.test(value)) ||
      new Set(seasonIds).size !== seasonIds.length) {
    throw new TypeError("SOCCER_V4_HISTORICAL_SEASONS_INVALID");
  }
  if (!Number.isSafeInteger(config.maxCallsPer30Days) || config.maxCallsPer30Days <= 200 ||
      !Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 10 ||
      !Number.isSafeInteger(minimumRemaining) || minimumRemaining < 200 ||
      minimumRemaining >= config.maxCallsPer30Days) {
    throw new TypeError("SOCCER_V4_HISTORICAL_BUDGET_INVALID");
  }
  const competitionId = "sr:competition:17";
  const startDate = "2026-12-01";
  const endDateExclusive = "2026-12-27";
  return { seasonIds: [...seasonIds], maxCalls, minimumRemaining, competitionId, startDate, endDateExclusive };
}
