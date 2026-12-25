// HT remains optional until its independent calibration gate is satisfied.
const REQUIRED_MARKETS = Object.freeze([
  {periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",outcomes:["home","draw","away"],lineType:"none"},
  {periodCode:"FT",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",outcomes:["home_handicap","away_handicap"],lineType:"handicap"},
  {periodCode:"FT",marketCode:"SOCCER_TOTALS_2WAY",outcomes:["over","under"],lineType:"total"}
]);

function validMarketLine(market, lineType) {
  if (lineType === "none") return market.lineValue == null;
  const line = Number(market.lineValue);
  if (!Number.isFinite(line) || Math.abs(line * 4 - Math.round(line * 4)) > 1e-8) return false;
  if (lineType === "handicap") return Math.abs(line) <= 4;
  return line > 0 && line <= 4;
}

function hasRequiredOutcomes(market, requiredTypes) {
  const outcomes = (market.books || []).flatMap(book => book.outcomes || []);
  return requiredTypes.every(type => outcomes.some(outcome =>
    outcome.type === type &&
    outcome.bettable === true &&
    Number.isFinite(Number(outcome.oddsDecimal)) &&
    Number(outcome.oddsDecimal) > 1 &&
    Number(outcome.oddsDecimal) < 1000
  ));
}

function isPrematchDisplayEligible(event, now) {
  if (!event || event.startTimeConfirmed !== true || event.betstopActive === true || event.replacedBy) return false;
  const status = String(event.status || "").toLowerCase();
  const scheduledAt = Date.parse(String(event.scheduled || ""));
  return ["not_started","scheduled"].includes(status) &&
    Number.isFinite(scheduledAt) && scheduledAt > now + 5 * 60_000;
}

function hasCompleteFt1x2DisplayMarket(event, now) {
  return (event.markets || []).some(market =>
    market.marketCode === "SOCCER_1X2_3WAY" &&
    market.periodCode === "FT" &&
    market.isActive === true &&
    Date.parse(String(market.oddsExpiresAt || "")) > now &&
    validMarketLine(market, "none") &&
    hasRequiredOutcomes(market, ["home","draw","away"])
  );
}

export function filterPublicFt1x2Events(events, {now = Date.now()} = {}) {
  const eligible = (events || []).filter(event => isPrematchDisplayEligible(event, now));
  const complete = eligible.filter(event => hasCompleteBettableMarketSet(event, now));
  // Display an event once its FT 1X2 market is complete. Keep other active,
  // publication-gated markets on that event; full coverage remains a separate
  // requirement for betting readiness.
  const display = eligible.filter(event => hasCompleteFt1x2DisplayMarket(event, now));
  return {
    events: display,
    eligibleEvents: eligible.length,
    completeEvents: complete.length,
    incompleteEvents: eligible.length - complete.length,
    displayEvents: display.length
  };
}

export function hasCompleteBettableMarketSet(event, now = Date.now()) {
  if (!event || event.startTimeConfirmed !== true || event.betstopActive === true || event.replacedBy) {
    return false;
  }
  const status = String(event.status || "").toLowerCase();
  const scheduledAt = Date.parse(String(event.scheduled || ""));
  if (!["not_started","scheduled"].includes(status) || !Number.isFinite(scheduledAt) ||
      scheduledAt <= now + 5 * 60_000) return false;

  return REQUIRED_MARKETS.every(requirement =>
    (event.markets || []).some(market =>
      market.marketCode === requirement.marketCode &&
      market.periodCode === requirement.periodCode &&
      market.isActive === true &&
      Date.parse(String(market.oddsExpiresAt || "")) > now &&
      validMarketLine(market, requirement.lineType) &&
      hasRequiredOutcomes(market, requirement.outcomes)
    )
  );
}

export function applyFixtureScopedBettable(events, {globalReady = false, now = Date.now()} = {}) {
  return (events || []).map(event => {
    const fixtureReady = globalReady === true && hasCompleteBettableMarketSet(event, now);
    return {
      ...event,
      markets: (event.markets || []).map(market => ({
        ...market,
        books: (market.books || []).map(book => ({
          ...book,
          outcomes: (book.outcomes || []).map(outcome => ({
            ...outcome,
            bettable: fixtureReady && outcome.bettable === true
          }))
        }))
      }))
    };
  });
}

export function filterCompleteBettableEvents(events, {now = Date.now()} = {}) {
  const eligible = (events || []).filter(event => {
    if (!event || event.startTimeConfirmed !== true || event.betstopActive === true || event.replacedBy) return false;
    const status = String(event.status || "").toLowerCase();
    const scheduledAt = Date.parse(String(event.scheduled || ""));
    return ["not_started","scheduled"].includes(status) &&
      Number.isFinite(scheduledAt) && scheduledAt > now + 5 * 60_000;
  });
  const complete = eligible.filter(event => hasCompleteBettableMarketSet(event, now));
  return {
    events: complete,
    eligibleEvents: eligible.length,
    incompleteEvents: eligible.length - complete.length
  };
}
