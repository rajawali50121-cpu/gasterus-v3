const REQUIRED_MARKETS = Object.freeze([
  {periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",outcomes:["home","draw","away"],lineType:"none"},
  {periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",outcomes:["home","draw","away"],lineType:"none"},
  {periodCode:"FT",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",outcomes:["home_handicap","away_handicap"],lineType:"handicap"},
  {periodCode:"HT",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",outcomes:["home_handicap","away_handicap"],lineType:"handicap"},
  {periodCode:"FT",marketCode:"SOCCER_TOTALS_2WAY",outcomes:["over","under"],lineType:"total"},
  {periodCode:"HT",marketCode:"SOCCER_TOTALS_2WAY",outcomes:["over","under"],lineType:"total"}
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

export function hasCompleteBettableMarketSet(event, now = Date.now()) {
  if (!event || event.startTimeConfirmed !== true || event.betstopActive === true || event.replacedBy) {
    return false;
  }
  const status = String(event.status || "").toLowerCase();
  const scheduledAt = Date.parse(String(event.scheduled || ""));
  if (!["not_started","scheduled"].includes(status) || !Number.isFinite(scheduledAt) ||
      scheduledAt <= now + 5 * 60_000) return false;

  return REQUIRED_MARKETS.every(requirement => {
    const market = (event.markets || []).find(item =>
      item.marketCode === requirement.marketCode &&
      item.periodCode === requirement.periodCode &&
      item.isActive === true &&
      Date.parse(String(item.oddsExpiresAt || "")) > now
    );
    return Boolean(market) &&
      validMarketLine(market, requirement.lineType) &&
      hasRequiredOutcomes(market, requirement.outcomes);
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
