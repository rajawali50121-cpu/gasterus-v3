const MINUTE = 60_000;

function positiveInteger(name, value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(name + " must be a positive integer");
  return parsed;
}

export function loadSoccerV4Config(env = process.env, { allowHistoricalImport = false } = {}) {
  const enabled = env.SPORTRADAR_SOCCER_ENABLED === "true" ||
    (allowHistoricalImport === true &&
      String(env.SPORTSBOOK_HISTORICAL_IMPORT_ENABLED || "").toLowerCase() === "true");
  const pollMinutes = positiveInteger("SPORTRADAR_SOCCER_POLL_MINUTES", env.SPORTRADAR_SOCCER_POLL_MINUTES ?? 60);
  if (pollMinutes !== 60) throw new Error("Soccer v4 Daily Summaries polling must be exactly 60 minutes to match the official non-live update recommendation and trial budget");
  const maxCallsPerCycle = positiveInteger("SPORTRADAR_SOCCER_MAX_CALLS_PER_CYCLE", env.SPORTRADAR_SOCCER_MAX_CALLS_PER_CYCLE ?? 2);
  const resultBufferMinutes = positiveInteger("SPORTRADAR_SOCCER_RESULT_BUFFER_MINUTES", env.SPORTRADAR_SOCCER_RESULT_BUFFER_MINUTES ?? 150);
  const maxLookbackDays = positiveInteger("SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS", env.SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS ?? 2);
  if (maxLookbackDays > 14) throw new Error("SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS must not exceed 14");
  const correctionWatchDays = positiveInteger("SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS", env.SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS ?? 7);
  if (correctionWatchDays > 30) throw new Error("SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS must not exceed 30");
  if (maxCallsPerCycle < 1 || maxCallsPerCycle > 2) throw new Error("Soccer v4 supports one or two requests per hourly cycle");

  if (!enabled) return Object.freeze({
    enabled, pollIntervalMs: pollMinutes * MINUTE, maxCallsPerCycle,
    resultBufferMinutes, maxLookbackDays, correctionWatchDays
  });

  const apiKey = String(env.SPORTRADAR_SOCCER_API_KEY || env.SPORTRADAR_API_KEY || "").trim();
  if (!apiKey) throw new Error("SPORTRADAR_SOCCER_API_KEY or SPORTRADAR_API_KEY is required when Soccer v4 is enabled");
  const accessLevel = String(env.SPORTRADAR_SOCCER_ACCESS_LEVEL || env.SPORTRADAR_ACCESS_LEVEL || "trial").toLowerCase();
  if (!["trial", "production"].includes(accessLevel)) throw new Error("SPORTRADAR_ACCESS_LEVEL must be trial or production");

  const quotaRaw = env.SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS;
  const initialRaw = env.SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE;
  if (quotaRaw === undefined || initialRaw === undefined) {
    throw new Error("Soccer v4 requires explicit SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS and SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE");
  }
  const maxCallsPer30Days = positiveInteger("SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS", quotaRaw);
  const initialCallsUsed30Days = Number(initialRaw);
  if (!Number.isSafeInteger(initialCallsUsed30Days) || initialCallsUsed30Days < 0 || initialCallsUsed30Days > maxCallsPer30Days) {
    throw new Error("SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE must be an integer within the Soccer quota");
  }
  // A shared key may already have consumed Soccer quota outside this worker.
  // Require explicit confirmation before reusing it across Odds + Soccer.
  if (!env.SPORTRADAR_SOCCER_API_KEY &&
      String(env.SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED || "").toLowerCase() !== "true") {
    throw new Error("Shared Sportradar key requires confirmed Soccer product usage; set SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED=true only after checking provider reporting");
  }
  if (accessLevel === "trial" && maxCallsPer30Days > 800) {
    throw new Error("Soccer trial internal budget must not exceed 800 calls per rolling 30 days");
  }
  // Reserve enough quota to monitor one ticketed event date through its
  // hourly match-day polls, configured pending-result lookback, and correction watch.
  // Runtime quota reservation remains authoritative for every actual provider request.
  const minimumCallsForOneTicketDate = 24 + maxLookbackDays + correctionWatchDays;
  const minimumQuotaReserve = Math.max(minimumCallsForOneTicketDate, 200);
  const defaultResultsReserve = Math.max(
    minimumQuotaReserve,
    Math.floor(maxCallsPer30Days * 0.20)
  );
  const resultsReserveCallsPer30Days = positiveInteger(
    "SPORTRADAR_SOCCER_RESULTS_RESERVED_CALLS_PER_30_DAYS",
    env.SPORTRADAR_SOCCER_RESULTS_RESERVED_CALLS_PER_30_DAYS ?? defaultResultsReserve
  );
  if (resultsReserveCallsPer30Days < minimumQuotaReserve ||
      resultsReserveCallsPer30Days >= maxCallsPer30Days ||
      maxCallsPer30Days - initialCallsUsed30Days < resultsReserveCallsPer30Days) {
    throw new Error("Soccer quota budget is insufficient: reserve at least one ticket-date result cycle and fit within remaining provider quota");
  }
  if (maxCallsPer30Days - initialCallsUsed30Days < minimumCallsForOneTicketDate) {
    throw new Error("Soccer quota budget is insufficient to monitor one ticketed event date safely");
  }
  const language = String(env.SPORTRADAR_SOCCER_LANGUAGE || "en").trim();
  const requestTimeoutMs = positiveInteger("SPORTRADAR_SOCCER_TIMEOUT_MS", env.SPORTRADAR_SOCCER_TIMEOUT_MS ?? 15000);

  return Object.freeze({
    enabled, apiKey, accessLevel, language, maxCallsPer30Days, initialCallsUsed30Days,
    maxCallsPerCycle, resultsReserveCallsPer30Days,
    pollIntervalMs: pollMinutes * MINUTE, requestTimeoutMs,
    resultBufferMinutes, maxLookbackDays, correctionWatchDays,
    baseUrl: "https://api.sportradar.com/soccer/" + accessLevel + "/v4/" + language
  });
}

