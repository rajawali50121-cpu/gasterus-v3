import { randomUUID } from "node:crypto";

const SCALE = 1_000_000n;
const MAX_ODDS = 1000n * SCALE;
const MARKET_TYPES = new Set(["SOCCER_1X2_3WAY", "SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function toBps(value, code) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) fail(code);
  return BigInt(value);
}

export function decimalOddsToMicros(value) {
  const input = String(value ?? "").trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(input);
  if (!match) fail("INTERNAL_ODDS_FORMAT_INVALID");
  const result = BigInt(match[1]) * SCALE +
    BigInt((match[2] || "").padEnd(6, "0") || "0");
  if (result <= SCALE || result > MAX_ODDS) fail("INTERNAL_ODDS_OUT_OF_RANGE");
  return result;
}

function microsToDecimal(value) {
  const whole = value / SCALE;
  const fraction = String(value % SCALE).padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function validateSelections(selections, marketType) {
  if (!MARKET_TYPES.has(marketType)) fail("INTERNAL_MARKET_TYPE_UNSUPPORTED");
  const expected = marketType === "SOCCER_1X2_3WAY" ? 3 : 2;
  if (!Array.isArray(selections) || selections.length !== expected) fail("INTERNAL_MARKET_SELECTION_COUNT_INVALID");
  const keys = new Set();
  let total = 0;
  for (const selection of selections) {
    if (!selection || typeof selection.key !== "string" || !selection.key.trim() ||
        keys.has(selection.key) || !Number.isFinite(selection.fairProbability) ||
        selection.fairProbability <= 0 || selection.fairProbability >= 1) {
      fail("INTERNAL_MARKET_SELECTION_INVALID");
    }
    keys.add(selection.key);
    total += selection.fairProbability;
  }
  if (Math.abs(total - 1) > 0.000001) fail("INTERNAL_MARKET_PROBABILITIES_NOT_NORMALIZED");
  return selections;
}

/**
 * Converts internally authored fair probabilities into decimal prices.
 * Margin is applied proportionally, preserving the relative fair probabilities.
 */
export function priceMarket({ marketType, selections, marginBps }) {
  const rows = validateSelections(selections, marketType);
  const margin = Number(toBps(marginBps, "INTERNAL_MARGIN_INVALID")) / 10_000;
  if (margin <= 0 || margin > 0.25) fail("INTERNAL_MARGIN_OUT_OF_RANGE");
  // A proportional overround can push a very strong favourite above 100%
  // implied probability, producing decimal odds below 1.00. Reduce only the
  // effective margin for that market so every selection remains a valid price.
  const maxFairProbability=Math.max(...rows.map(row=>row.fairProbability));
  const maxImpliedProbability=0.99; // minimum decimal price: 1.01
  if(maxFairProbability>=maxImpliedProbability)fail("INTERNAL_ODDS_OUT_OF_RANGE");
  const effectiveMargin=Math.min(margin,maxImpliedProbability/maxFairProbability-1);
  return rows.map(row => {
    const odds = 1 / (row.fairProbability * (1 + effectiveMargin));
    const micros = BigInt(Math.floor(odds * Number(SCALE)));
    if (micros < 1_010_000n || micros > MAX_ODDS) fail("INTERNAL_ODDS_OUT_OF_RANGE");
    return { key: row.key, fairProbability: row.fairProbability, oddsDecimal: microsToDecimal(micros) };
  });
}

/**
 * Liability adjustment lowers prices on outcomes carrying excessive gross
 * payout liability and raises prices on under-exposed outcomes, within a
 * configured probability-shift cap. Exposure is supplied by the internal
 * ledger/risk service; this function never reads provider odds or balances.
 */
export function balanceMarketLiability({
  marketType, selections, marginBps, exposureBySelection,
  maxProbabilityShiftBps = 150
}) {
  const rows = validateSelections(selections, marketType);
  const maxShift = Number(toBps(maxProbabilityShiftBps, "INTERNAL_LIABILITY_SHIFT_INVALID")) / 10_000;
  if (maxShift > 0.05) fail("INTERNAL_LIABILITY_SHIFT_OUT_OF_RANGE");
  if (!exposureBySelection || typeof exposureBySelection !== "object") fail("INTERNAL_EXPOSURE_REQUIRED");
  const exposures = rows.map(row => {
    const value = exposureBySelection[row.key];
    if (!Number.isSafeInteger(value) || value < 0) fail("INTERNAL_EXPOSURE_INVALID");
    return value;
  });
  const mean = exposures.reduce((sum, value) => sum + value, 0) / exposures.length;
  const maxDeviation = Math.max(1, ...exposures.map(value => Math.abs(value - mean)));
  const adjusted = rows.map((row, index) => {
    const relative = (exposures[index] - mean) / maxDeviation;
    const shift = relative * maxShift;
    return { ...row, adjustedProbability: row.fairProbability * (1 + shift) };
  });
  const total = adjusted.reduce((sum, row) => sum + row.adjustedProbability, 0);
  const normalized = adjusted.map(row => ({
    key: row.key,
    fairProbability: row.fairProbability,
    adjustedProbability: row.adjustedProbability / total
  }));
  const prices = priceMarket({
    marketType,
    marginBps,
    selections: normalized.map(row => ({ key: row.key, fairProbability: row.adjustedProbability }))
  });
  return prices.map(price => ({
    ...price,
    fairProbability: normalized.find(row => row.key === price.key).fairProbability,
    adjustedProbability: normalized.find(row => row.key === price.key).adjustedProbability
  }));
}


export function readSportsbookRiskGuardLimits(env = process.env) {
  const names = [
    "SPORTSBOOK_MAX_STAKE",
    "SPORTSBOOK_MAX_MEMBER_EXPOSURE",
    "SPORTSBOOK_MAX_MARKET_LIABILITY",
    "SPORTSBOOK_MAX_EVENT_LIABILITY"
  ];
  const values = Object.fromEntries(names.map(name => {
    const raw = String(env[name] ?? "").trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : null;
    return [name, Number.isSafeInteger(value) && value > 0 ? value : null];
  }));
  return {
    configured: names.every(name => values[name] !== null),
    maxStake: values.SPORTSBOOK_MAX_STAKE,
    maxMemberExposure: values.SPORTSBOOK_MAX_MEMBER_EXPOSURE,
    maxMarketLiability: values.SPORTSBOOK_MAX_MARKET_LIABILITY,
    maxEventLiability: values.SPORTSBOOK_MAX_EVENT_LIABILITY
  };
}

export function assertSportsbookRiskExposure({
  stake, maxStake, currentMemberExposure, newMemberExposure, maxMemberExposure,
  currentMarketLiability, newMarketLiability, maxMarketLiability
}) {
  const values = [
    stake, maxStake, currentMemberExposure, newMemberExposure, maxMemberExposure,
    currentMarketLiability, newMarketLiability, maxMarketLiability
  ];
  if (!values.every(Number.isSafeInteger) || values.some(value => value < 0) ||
      maxStake === 0 || maxMemberExposure === 0 || maxMarketLiability === 0) {
    fail("SPORTSBOOK_RISK_LIMIT_CONFIG_INVALID");
  }
  if (stake > maxStake) fail("SPORTSBOOK_MAX_STAKE_EXCEEDED");
  if (BigInt(currentMemberExposure) + BigInt(newMemberExposure) > BigInt(maxMemberExposure)) {
    fail("SPORTSBOOK_MAX_MEMBER_EXPOSURE_EXCEEDED");
  }
  if (BigInt(currentMarketLiability) + BigInt(newMarketLiability) > BigInt(maxMarketLiability)) {
    fail("SPORTSBOOK_MAX_MARKET_LIABILITY_EXCEEDED");
  }
  return true;
}

export function assertSportsbookEventLiability({
  currentEventLiability,newEventLiability,maxEventLiability
}={}){
  const values=[currentEventLiability,newEventLiability,maxEventLiability];
  if(!values.every(Number.isSafeInteger)||values.some(value=>value<0)||maxEventLiability===0){
    fail("SPORTSBOOK_EVENT_LIABILITY_CONFIG_INVALID");
  }
  if(BigInt(currentEventLiability)+BigInt(newEventLiability)>BigInt(maxEventLiability)){
    fail("SPORTSBOOK_MAX_EVENT_LIABILITY_EXCEEDED");
  }
  return true;
}

export function createAutoBetstop({ eventId, reason, incidentType, now = new Date().toISOString() }) {
  if (typeof eventId !== "string" || !/^sr:sport_event:\d+$/.test(eventId)) fail("INTERNAL_BETSTOP_EVENT_INVALID");
  if (!["GOAL", "PENALTY", "RED_CARD", "VAR", "UNKNOWN_INCIDENT"].includes(incidentType)) {
    fail("INTERNAL_BETSTOP_INCIDENT_INVALID");
  }
  if (typeof reason !== "string" || !reason.trim()) fail("INTERNAL_BETSTOP_REASON_REQUIRED");
  if (!Number.isFinite(Date.parse(now))) fail("INTERNAL_BETSTOP_TIMESTAMP_INVALID");
  return {
    id: randomUUID(), eventId, active: true, incidentType,
    reason: reason.trim().slice(0, 500), createdAt: new Date(now).toISOString()
  };
}

export function assertFreshInternalFixture({
  snapshotAt,providerGeneratedAt,maxAgeSeconds,now=Date.now()
}={}){
  if(!Number.isSafeInteger(maxAgeSeconds)||maxAgeSeconds<60||maxAgeSeconds>86400||
     !Number.isFinite(now))fail("INTERNAL_FIXTURE_FRESHNESS_CONFIG_INVALID");
  const snapshot=Date.parse(snapshotAt);
  const generated=Date.parse(providerGeneratedAt);
  const maxAgeMs=maxAgeSeconds*1000;
  if(!Number.isFinite(snapshot)||!Number.isFinite(generated)||
     snapshot>now+60_000||generated>now+60_000||
     now-snapshot>maxAgeMs||now-generated>maxAgeMs){
    fail("INTERNAL_FIXTURE_STALE");
  }
  return true;
}

export function assertMarketAcceptingBets({ marketActive, eventStatus, betstopActive, oddsStatus, now = Date.now(), oddsExpiresAt }) {
  if (marketActive !== true || oddsStatus !== "ACTIVE") fail("INTERNAL_MARKET_NOT_ACTIVE");
  if (!["not_started", "scheduled"].includes(String(eventStatus).toLowerCase())) fail("INTERNAL_EVENT_NOT_PREMATCH");
  if (betstopActive === true) fail("INTERNAL_BETSTOP_ACTIVE");
  const expiry = Date.parse(oddsExpiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) fail("INTERNAL_ODDS_EXPIRED");
  return true;
}


/**
 * Prevents a repricing cycle from moving any selection price beyond the
 * configured relative movement limit. Existing markets must retain the exact
 * same selection identity set; incomplete comparisons fail closed.
 */
export function evaluateOddsMovement({ previousSelections, nextSelections, maxMovementBps }) {
  if (!Array.isArray(previousSelections) || !Array.isArray(nextSelections) ||
      !Number.isSafeInteger(maxMovementBps) || maxMovementBps < 1 || maxMovementBps > 5000) {
    fail("INTERNAL_ODDS_MOVEMENT_INPUT_INVALID");
  }
  const previous = new Map();
  for (const row of previousSelections) {
    const key=String(row?.key||"");
    if(!key||previous.has(key))fail("INTERNAL_ODDS_MOVEMENT_INPUT_INVALID");
    previous.set(key,String(row?.oddsDecimal??""));
  }
  const nextKeys=new Set();
  const movements = nextSelections.map(row => {
    const key = String(row?.key || "");
    if(!key||nextKeys.has(key))fail("INTERNAL_ODDS_MOVEMENT_INPUT_INVALID");
    nextKeys.add(key);
    const before = previous.get(key);
    const after = String(row?.oddsDecimal??"");
    let beforeMicros,afterMicros;
    try{
      afterMicros=decimalOddsToMicros(after);
      if(before!==undefined)beforeMicros=decimalOddsToMicros(before);
    }catch{
      fail("INTERNAL_ODDS_MOVEMENT_INPUT_INVALID");
    }
    if (before === undefined) return { key, previousOdds: null, nextOdds: Number(after), movementBps: null, withinLimit: true };
    const difference=afterMicros>=beforeMicros?afterMicros-beforeMicros:beforeMicros-afterMicros;
    const movementBps=Number((difference*10_000n+beforeMicros-1n)/beforeMicros);
    return { key, previousOdds: Number(before), nextOdds: Number(after), movementBps, withinLimit: movementBps <= maxMovementBps };
  });
  if (previous.size !== nextSelections.length || movements.some(row => !previous.has(row.key))) {
    fail("INTERNAL_ODDS_MOVEMENT_SELECTION_MISMATCH");
  }
  return {
    allowed: movements.every(row => row.withinLimit),
    maxMovementBps,
    largestMovementBps: movements.reduce((max, row) => Math.max(max, row.movementBps || 0), 0),
    movements
  };
}
