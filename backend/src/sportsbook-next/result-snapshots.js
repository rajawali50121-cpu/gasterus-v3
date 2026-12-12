function parseProviderPayload(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return {};
}

function validScore(value) {
  return Number.isInteger(value) && value >= 0;
}

function regularPeriodScore(providerStatus, periodNumber) {
  const periods = Array.isArray(providerStatus?.period_scores)
    ? providerStatus.period_scores
    : [];
  const matches = periods.filter(period =>
    period?.type === "regular_period" && Number(period?.number) === periodNumber
  );
  if (matches.length !== 1) return null;
  const period = matches[0];
  if (!validScore(period.home_score) || !validScore(period.away_score)) return null;
  return { homeScore: period.home_score, awayScore: period.away_score };
}

export function buildSoccerResultSnapshot(result) {
  const payload = parseProviderPayload(result?.provider_payload ?? result?.providerPayload);
  const status = payload?.sport_event_status ?? {};
  const soccer = payload?.soccer_v4 ?? {};
  const periodCode = String(result?.period_code ?? result?.periodCode ?? "FT").toUpperCase();
  const halftimeScore = regularPeriodScore(status, 1);
  const settlementScore = periodCode === "HT"
    ? halftimeScore
    : {
        homeScore: validScore(result?.home_score) ? result.home_score : null,
        awayScore: validScore(result?.away_score) ? result.away_score : null
      };
  return {
    providerEventId: result?.provider_event_id ?? result?.providerEventId ?? null,
    resultSource: result?.result_source ?? result?.resultSource ?? null,
    eventStatus: String(result?.event_status ?? result?.eventStatus ?? "").toLowerCase(),
    periodCode,
    homeScore: settlementScore?.homeScore ?? null,
    awayScore: settlementScore?.awayScore ?? null,
    settlementHomeScore: settlementScore?.homeScore ?? null,
    settlementAwayScore: settlementScore?.awayScore ?? null,
    homeNormaltimeScore: periodCode === "FT" && validScore(status.home_normaltime_score) ? status.home_normaltime_score : null,
    awayNormaltimeScore: periodCode === "FT" && validScore(status.away_normaltime_score) ? status.away_normaltime_score : null,
    halftimeHomeScore: periodCode === "HT" ? halftimeScore?.homeScore ?? null : null,
    halftimeAwayScore: periodCode === "HT" ? halftimeScore?.awayScore ?? null : null,
    scorePeriod: periodCode === "FT" ? soccer.score_period ?? null : null,
    matchStatus: String(status.match_status ?? "").toLowerCase() || null,
    verified: result?.verified === true,
    validationRequired: soccer.validation_required === true,
    decidedByFederation: soccer.decided_by_fed === true,
    scoutAbandoned: soccer.scout_abandoned === true,
    receivedAt: result?.received_at ?? result?.receivedAt ?? null
  };
}

function comparableResultSnapshot(value) {
  const periodCode = String(value?.periodCode ?? value?.period_code ?? "FT").toUpperCase();
  const homeScore = periodCode === "HT"
    ? validScore(value?.settlementHomeScore) ? value.settlementHomeScore
      : validScore(value?.halftimeHomeScore) ? value.halftimeHomeScore : null
    : validScore(value?.homeScore) ? value.homeScore : null;
  const awayScore = periodCode === "HT"
    ? validScore(value?.settlementAwayScore) ? value.settlementAwayScore
      : validScore(value?.halftimeAwayScore) ? value.halftimeAwayScore : null
    : validScore(value?.awayScore) ? value.awayScore : null;
  return {
    resultSource: value?.resultSource ?? value?.result_source ?? null,
    eventStatus: String(value?.eventStatus ?? value?.event_status ?? "").toLowerCase(),
    periodCode,
    homeScore,
    awayScore,
    homeNormaltimeScore: periodCode === "FT" && validScore(value?.homeNormaltimeScore) ? value.homeNormaltimeScore : null,
    awayNormaltimeScore: periodCode === "FT" && validScore(value?.awayNormaltimeScore) ? value.awayNormaltimeScore : null,
    halftimeHomeScore: periodCode === "HT" && validScore(value?.halftimeHomeScore) ? value.halftimeHomeScore : null,
    halftimeAwayScore: periodCode === "HT" && validScore(value?.halftimeAwayScore) ? value.halftimeAwayScore : null,
    scorePeriod: periodCode === "FT" ? value?.scorePeriod ?? null : null,
    matchStatus: String(value?.matchStatus ?? "").toLowerCase() || null,
    verified: value?.verified === true,
    validationRequired: value?.validationRequired === true,
    decidedByFederation: value?.decidedByFederation === true,
    scoutAbandoned: value?.scoutAbandoned === true
  };
}

export function hasSettledSoccerResultChanged(settledSnapshot, currentSnapshot) {
  if (!settledSnapshot || !currentSnapshot) return false;
  const before = comparableResultSnapshot(settledSnapshot);
  const current = comparableResultSnapshot(currentSnapshot);
  return Object.keys(before).some(key => before[key] !== current[key]);
}

