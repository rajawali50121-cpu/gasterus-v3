const APPROVED_EPL_SEASONS = Object.freeze([
  { id: "sr:season:118689", name: "Premier League 24/25" },
  { id: "sr:season:130281", name: "Premier League 25/26" }
]);

export function validateHistoricalImportPlan({
  config, seasonIds, maxCalls = 10, minimumRemaining = 200
} = {}) {
  if (!config?.enabled) throw new Error("SOCCER_V4_DISABLED");
  if (!Array.isArray(seasonIds) || seasonIds.length !== APPROVED_EPL_SEASONS.length ||
      seasonIds.some((value, index) => value !== APPROVED_EPL_SEASONS[index].id) ||
      new Set(seasonIds).size !== seasonIds.length) {
    throw new TypeError("SOCCER_V4_HISTORICAL_SEASONS_INVALID");
  }
  if (!Number.isSafeInteger(config.maxCallsPer30Days) || config.maxCallsPer30Days <= 200 ||
      !Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 10 ||
      !Number.isSafeInteger(minimumRemaining) || minimumRemaining < 200 ||
      minimumRemaining >= config.maxCallsPer30Days) {
    throw new TypeError("SOCCER_V4_HISTORICAL_BUDGET_INVALID");
  }
  return {
    seasonIds: [...seasonIds],
    maxCalls,
    minimumRemaining,
    competitionId: "sr:competition:17",
    discoveryCalls: 1,
    summaryCallBudget: maxCalls - 1
  };
}

export function validateHistoricalSeasonRecords({
  seasonIds, seasonRecords, competitionId = "sr:competition:17"
} = {}) {
  if (!Array.isArray(seasonIds) || !Array.isArray(seasonRecords) ||
      seasonRecords.length !== seasonIds.length) {
    throw new Error("SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID");
  }
  const recordsById = new Map(seasonRecords.map(season => [season?.id, season]));
  if (recordsById.size !== seasonIds.length) {
    throw new Error("SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID");
  }
  const expected = new Map(APPROVED_EPL_SEASONS.map(season => [season.id, season.name]));
  return seasonIds.map(seasonId => {
    const season = recordsById.get(seasonId);
    const validDate = value => typeof value === "string" &&
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) &&
      Number.isFinite(Date.parse(value + "T00:00:00Z")) &&
      new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
    if (!season || season.competition_id !== competitionId ||
        season.name !== expected.get(seasonId) || season.disabled === true ||
        !validDate(season.start_date) || !validDate(season.end_date) ||
        season.start_date >= season.end_date) {
      throw new Error("SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID");
    }
    return {
      id: seasonId, name: season.name,
      startDate: season.start_date, endDate: season.end_date
    };
  });
}
