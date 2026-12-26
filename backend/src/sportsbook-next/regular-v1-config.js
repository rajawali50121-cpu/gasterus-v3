const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const INTERNAL_MAX_CALLS_PER_30_DAYS = 800;
const WORKER_CALLS_PER_30_DAYS = 480;
const HEADROOM_CALLS_PER_30_DAYS = 160;

function positiveInteger(name, value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(name + " must be a positive integer");
  return parsed;
}

export function loadRegularV1Config(env = process.env) {
  const oneShot = String(env.SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED || "").toLowerCase() === "true";
  const enabled = String(env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true" || oneShot;
  if (!enabled) return Object.freeze({ enabled: false });

  const apiKey = String(env.SPORTRADAR_API_KEY || "").trim();
  if (!apiKey) throw new Error("SPORTRADAR_API_KEY is required for Regular v1");
  const accessLevel = String(env.SPORTRADAR_REGULAR_ACCESS_LEVEL || env.SPORTRADAR_ACCESS_LEVEL || "trial").toLowerCase();
  if (!["trial", "production"].includes(accessLevel)) throw new Error("SPORTRADAR_REGULAR_ACCESS_LEVEL must be trial or production");
  if (env.SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS === undefined ||
      env.SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE === undefined) {
    throw new Error("Regular v1 requires an explicit provider quota and actual initial usage baseline");
  }
  if (String(env.SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED || "").toLowerCase() !== "true") {
    throw new Error("Regular v1 quota baseline is unconfirmed");
  }

  const providerQuotaPer30Days = positiveInteger(
    "SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS",
    env.SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS
  );
  const initialCallsUsed30Days = Number(env.SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE);
  if (!Number.isSafeInteger(initialCallsUsed30Days) ||
      initialCallsUsed30Days < 0 || initialCallsUsed30Days > providerQuotaPer30Days) {
    throw new Error("SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE is invalid");
  }
  if (env.SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE === undefined ||
      env.SPORTRADAR_REGULAR_INITIAL_WORKER_30_DAY_USAGE === undefined) {
    throw new Error("Regular v1 requires explicit managed and worker initial usage baselines");
  }
  const initialManagedCallsUsed30Days = Number(env.SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE);
  const initialWorkerCallsUsed30Days = Number(env.SPORTRADAR_REGULAR_INITIAL_WORKER_30_DAY_USAGE);
  if (!Number.isSafeInteger(initialManagedCallsUsed30Days) || initialManagedCallsUsed30Days < 0 ||
      !Number.isSafeInteger(initialWorkerCallsUsed30Days) || initialWorkerCallsUsed30Days < 0) {
    throw new Error("Regular v1 managed and worker initial usage baselines are invalid");
  }
  const providerRemainingAtBaseline = providerQuotaPer30Days - initialCallsUsed30Days;
  const managedBudgetPer30Days = Math.min(INTERNAL_MAX_CALLS_PER_30_DAYS, providerRemainingAtBaseline);
  if (initialManagedCallsUsed30Days > managedBudgetPer30Days ||
      initialWorkerCallsUsed30Days > WORKER_CALLS_PER_30_DAYS ||
      initialWorkerCallsUsed30Days > initialManagedCallsUsed30Days) {
    throw new Error("Regular v1 initial managed or worker usage exceeds its internal quota");
  }

  const pollMinutes = positiveInteger("SPORTRADAR_REGULAR_POLL_MINUTES", env.SPORTRADAR_REGULAR_POLL_MINUTES, 4320);
  if (pollMinutes !== 4320) {
    throw new Error("SPORTRADAR_REGULAR_POLL_MINUTES must be 4320 for the approved rolling-quota-safe full-schedule refresh");
  }
  const daysAhead = oneShot ? 0 : Number(env.SPORTRADAR_REGULAR_DAYS_AHEAD ?? 3);
  if ((!oneShot && daysAhead !== 3) || (oneShot && daysAhead !== 0)) {
    throw new Error("SPORTRADAR_REGULAR_DAYS_AHEAD must match the approved mode");
  }
  const requestedPageSize = positiveInteger("SPORTRADAR_REGULAR_PAGE_SIZE", env.SPORTRADAR_REGULAR_PAGE_SIZE, 99);
  if (requestedPageSize > 100) throw new Error("SPORTRADAR_REGULAR_PAGE_SIZE cannot exceed the documented maximum of 100");
  // Regular v1 Trial returned one fewer JSON event than X-Result at limit=100.
  // Use the documented 99-item page size to keep the response count contract exact.
  const pageSize = Math.min(requestedPageSize, 99);
  const requestedMaxPagesPerDate = positiveInteger(
    "SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE",
    env.SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE,
    oneShot ? 10 : 12
  );
  if (requestedMaxPagesPerDate > 12) throw new Error("SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE cannot exceed 12");
  const maxPagesPerDate = oneShot ? Math.min(requestedMaxPagesPerDate, 10) : requestedMaxPagesPerDate;
  const requestedMaxCallsPerCycle = positiveInteger(
    "SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE",
    env.SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE,
    maxPagesPerDate * (daysAhead + 1)
  );
  const maxCallsPerCycle = oneShot ? Math.min(requestedMaxCallsPerCycle, 10) : requestedMaxCallsPerCycle;
  if (maxCallsPerCycle > (oneShot ? 10 : 48)) {
    throw new Error("SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE exceeds the approved mode cap");
  }
  if (maxCallsPerCycle < maxPagesPerDate * (daysAhead + 1)) {
    throw new Error("SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE is too small to complete the configured horizon");
  }

  const workerCallsLimitPer30Days = WORKER_CALLS_PER_30_DAYS;
  const minimumWorkerCalls30Days = workerCallsLimitPer30Days - initialWorkerCallsUsed30Days;
  const managedCallsRemainingAtBaseline = managedBudgetPer30Days - initialManagedCallsUsed30Days;
  if (managedCallsRemainingAtBaseline < minimumWorkerCalls30Days + HEADROOM_CALLS_PER_30_DAYS) {
    throw new Error(
      "Regular v1 rolling budget is insufficient: remaining worker calls " +
      minimumWorkerCalls30Days + ", safety headroom " +
      HEADROOM_CALLS_PER_30_DAYS + ", managed calls remaining " +
      managedCallsRemainingAtBaseline + ", provider remaining at baseline " +
      providerRemainingAtBaseline
    );
  }
  const headroomCallsPer30Days = managedCallsRemainingAtBaseline - minimumWorkerCalls30Days;
  if (headroomCallsPer30Days < HEADROOM_CALLS_PER_30_DAYS) {
    throw new Error("Regular v1 must preserve at least 160 calls of safety headroom");
  }

  const packageType = String(env.SPORTRADAR_REGULAR_PACKAGE_TYPE || "row").toLowerCase();
  if (!["row", "us"].includes(packageType)) throw new Error("SPORTRADAR_REGULAR_PACKAGE_TYPE must be row or us");
  const oddsFormat = String(env.SPORTRADAR_REGULAR_ODDS_FORMAT || "eu").toLowerCase();
  if (!["eu", "us", "uk"].includes(oddsFormat)) throw new Error("SPORTRADAR_REGULAR_ODDS_FORMAT must be eu, us or uk");
  const probeEventId = String(env.SPORTRADAR_REGULAR_MARKET_PROBE_EVENT_ID || "").trim();
  if (probeEventId && !/^sr:(?:sport_event|match):\d+$/.test(probeEventId)) {
    throw new Error("SPORTRADAR_REGULAR_MARKET_PROBE_EVENT_ID must be a valid sr:sport_event or sr:match URN");
  }
  const language = String(env.SPORTRADAR_LANGUAGE || "en").trim();
  const accessCode = accessLevel === "trial" ? "t" : "p";

  return Object.freeze({
    enabled: true, oneShot, apiKey, accessLevel, packageType, oddsFormat, language,
    sportId: "sr:sport:1",
    marketProbeEventId: probeEventId || null,
    regularBaseUrl: "https://api.sportradar.com/oddscomparison-" + packageType + accessCode + "1/" + language + "/" + oddsFormat,
    providerQuotaPer30Days, initialCallsUsed30Days,
    initialManagedCallsUsed30Days, initialWorkerCallsUsed30Days,
    internalMaxCallsPer30Days: INTERNAL_MAX_CALLS_PER_30_DAYS,
    providerRemainingAtBaseline, managedBudgetPer30Days,
    workerCallsLimitPer30Days, headroomCallsPer30Days,
    pollIntervalMs: pollMinutes * MINUTE_MS,
    futureRefreshIntervalMs: DAY_MS,
    daysAhead, pageSize, maxPagesPerDate, maxCallsPerCycle,
    minimumWorkerCalls30Days,
    requestTimeoutMs: positiveInteger("SPORTRADAR_REGULAR_TIMEOUT_MS", env.SPORTRADAR_REGULAR_TIMEOUT_MS, 15000)
  });
}
