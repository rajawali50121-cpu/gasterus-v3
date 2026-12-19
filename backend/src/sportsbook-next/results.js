const FINAL_STATUSES = new Set(["closed", "cancelled", "abandoned", "postponed"]);
const validTimestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString()
  : null;

export function normalizeSportEventId(value) {
  if (typeof value !== "string") return null;
  const match = value.match(/^sr:(?:match|sport_event):(\d+)$/);
  return match ? "sr:sport_event:" + match[1] : null;
}

function normalizeReplacedBy(value) {
  if (typeof value === "string") return normalizeSportEventId(value);
  if (value && typeof value === "object") return normalizeSportEventId(value.id);
  return null;
}

function normalTimeScore(status, side) {
  const direct = status?.[`home_normaltime_score`];
  const directValue = side === "home" ? direct : status?.away_normaltime_score;
  if (Number.isInteger(directValue) && directValue >= 0) return directValue;

  // Daily Summaries may omit the explicit normal-time fields but include both
  // regular periods. Sum exactly periods 1 and 2; never fold extra-time periods
  // or penalties into the regulation-time score used by FT settlement.
  const periods = Array.isArray(status?.period_scores)
    ? status.period_scores.filter(period =>
        String(period?.type || "").toLowerCase() === "regular_period")
    : [];
  if (periods.length !== 2) return null;
  const byNumber = new Map(periods.map(period => [
    Number(period.number),
    side === "home" ? period.home_score : period.away_score
  ]));
  if (byNumber.size !== 2 || ![1, 2].every(number =>
      Number.isInteger(byNumber.get(number)) && byNumber.get(number) >= 0)) return null;
  const score = byNumber.get(1) + byNumber.get(2);
  const total = side === "home" ? status?.home_score : status?.away_score;
  if (Number.isInteger(total) && total >= 0 && score > total) return null;
  return score;
}

export function normalizeSoccerResult(item, { generatedAt = null, receivedAt = null } = {}) {
  const event = item?.sport_event;
  const status = item?.sport_event_status;
  const eventId = normalizeSportEventId(event?.id);
  if (!eventId) throw new Error("SPORTRADAR_RESULT_EVENT_ID_INVALID");

  const eventStatus = typeof status?.status === "string" ? status.status.toLowerCase() : "unknown";
  const replacedBy = normalizeReplacedBy(event?.replaced_by);
  // FT 1X2 is graded on regulation time. Sportradar's home_score/away_score
  // are total match scores and can include extra time; never use them to grade FT.
  const homeScore = ["cancelled", "abandoned", "postponed"].includes(eventStatus) ? null
    : normalTimeScore(status, "home");
  const awayScore = ["cancelled", "abandoned", "postponed"].includes(eventStatus) ? null
    : normalTimeScore(status, "away");
  const totalHomeScore = ["cancelled", "abandoned", "postponed"].includes(eventStatus) ? null
    : Number.isInteger(status?.home_score) && status.home_score >= 0 ? status.home_score : null;
  const totalAwayScore = ["cancelled", "abandoned", "postponed"].includes(eventStatus) ? null
    : Number.isInteger(status?.away_score) && status.away_score >= 0 ? status.away_score : null;
  const providerGeneratedAt = validTimestamp(generatedAt || item?.generated_at);
  const isFinal = FINAL_STATUSES.has(eventStatus);
  const scoreComplete = ["cancelled", "abandoned", "postponed"].includes(eventStatus) || (homeScore !== null && awayScore !== null);
  const decidedByFederation = status?.decided_by_fed === true;
  const scoutAbandoned = status?.scout_abandoned === true;
  const validationReason = decidedByFederation ? "result_decided_by_federation"
    : scoutAbandoned ? "result_scout_abandoned"
      : eventStatus === "closed" && !scoreComplete ? "normal_time_score_unavailable" : null;
  const providerConfirmedVoid = ["cancelled", "abandoned", "postponed"].includes(eventStatus) &&
    !decidedByFederation && !scoutAbandoned;
  const verifiedFinal = providerConfirmedVoid ||
    (eventStatus === "closed" && scoreComplete && validationReason === null);

  return {
    eventId,
    replacedBy,
    validationRequired: !verifiedFinal,
    source: "sportradar-soccer-v4",
    status: eventStatus,
    homeScore,
    awayScore,
    totalHomeScore,
    totalAwayScore,
    scorePeriod: "NORMAL_TIME",
    decidedByFederation,
    scoutAbandoned,
    validationReason,
    providerGeneratedAt,
    receivedAt: validTimestamp(receivedAt) || new Date().toISOString(),
    isFinal,
    // "closed" is Sportradar's confirmed-result state. FT 1X2 requires the
    // normal-time score fields; a missing normal-time score is quarantined.
    // A provider-reported cancellation is terminal for void.
    verified: verifiedFinal,
    payload: item
  };
}

export function normalizeSoccerResults(payload, receivedAt = null, generatedAtOverride = null) {
  const summaries = payload?.summaries;
  if (!Array.isArray(summaries)) throw new Error("SPORTRADAR_RESULTS_SHAPE_INVALID");
  const normalized = new Map();
  for (const item of summaries) {
    const result = normalizeSoccerResult(item, {
      generatedAt: generatedAtOverride || payload.generated_at,
      receivedAt
    });
    const previous = normalized.get(result.eventId);
    const priority = value => ["cancelled", "abandoned", "postponed"].includes(value.status) && value.verified ? 4
      : value.status === "closed" && value.verified ? 3
        : value.status === "closed" || ["cancelled", "abandoned", "postponed"].includes(value.status) ? 2 : 1;
    const previousAt = previous?.providerGeneratedAt ? Date.parse(previous.providerGeneratedAt) : 0;
    const currentAt = result.providerGeneratedAt ? Date.parse(result.providerGeneratedAt) : 0;
    if (!previous || priority(result) > priority(previous) ||
        (priority(result) === priority(previous) && currentAt > previousAt)) {
      normalized.set(result.eventId, result);
    }
  }
  return [...normalized.values()];
}
