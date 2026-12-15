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

const REQUIRED_OUTCOMES = Object.freeze({
  SOCCER_1X2_3WAY: ["HOME", "DRAW", "AWAY"],
  SOCCER_ASIAN_HANDICAP_2WAY: ["HOME_HANDICAP", "AWAY_HANDICAP"],
  SOCCER_TOTALS_2WAY: ["OVER", "UNDER"]
});
const sourceTimestamp = value => {
  const parsed = value == null ? NaN : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
};
function lineMatches(actual, expected) {
  if (expected == null) return actual == null || actual === "";
  const a=Number(actual),b=Number(expected);
  return Number.isFinite(a)&&Math.abs(a-b)<0.00005;
}
export function deriveProviderBaseline(rows,{
  eventId,marketCode,periodCode,lineValue=null,now=Date.now(),maxAgeSeconds=900
}={}) {
  const providerProduct=periodCode==="FT"?"oddscomparison-prematch-v2":
    periodCode==="HT"?"oddscomparison-regular-v1":null;
  const required=REQUIRED_OUTCOMES[marketCode];
  if(!providerProduct||!required||!Array.isArray(rows)||
    !/^sr:sport_event:\\d+$/.test(String(eventId||""))||
    !Number.isSafeInteger(maxAgeSeconds)||maxAgeSeconds<1)return null;
  const books=new Map();
  for(const row of rows){
    if(row.provider_event_id!==eventId||row.provider_product!==providerProduct||
      row.period_code!==periodCode||row.market_code!==marketCode||
      row.market_live===true||row.market_active!==true||row.price_active!==true||
      String(row.expected_specifiers??"")!==String(row.actual_specifiers??""))continue;
    const outcome=String(row.outcomes?.[String(row.outcome_type||"").toUpperCase()]||"").toUpperCase();
    if(!required.includes(outcome))continue;
    const expectedLine=marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&outcome==="AWAY_HANDICAP"
      ?-Number(lineValue):lineValue;
    if(!lineMatches(row.line_value,expectedLine))continue;
    const odds=Number(row.odds_decimal),timestamp=sourceTimestamp(row.source_updated_at);
    if(!Number.isFinite(odds)||odds<=1||odds>1000||timestamp===null||
      timestamp>now+60_000||now-timestamp>maxAgeSeconds*1000)continue;
    const id=String(row.provider_book_id||"");
    if(!id)continue;
    const book=books.get(id)||new Map();
    if(book.has(outcome))book.set(outcome,null);
    else book.set(outcome,{odds,timestamp});
    books.set(id,book);
  }
  const vectors=[];let newest=0;
  for(const book of books.values()){
    if(required.some(code=>!book.has(code)||book.get(code)===null))continue;
    const implied=required.map(code=>1/book.get(code).odds);
    const overround=implied.reduce((sum,value)=>sum+value,0);
    if(!Number.isFinite(overround)||overround<=0)continue;
    vectors.push(implied.map(value=>value/overround));
    newest=Math.max(newest,...required.map(code=>book.get(code).timestamp));
  }
  if(!vectors.length)return null;
  const average=required.map((_,index)=>vectors.reduce((sum,vector)=>sum+vector[index],0)/vectors.length);
  const total=average.reduce((sum,value)=>sum+value,0);
  if(!Number.isFinite(total)||total<=0)return null;
  return {providerProduct,periodCode,marketCode,eventId,lineValue:lineValue==null?null:Number(lineValue),
    booksUsed:vectors.length,sourceUpdatedAt:new Date(newest).toISOString(),
    selections:required.map((key,index)=>({key,fairProbability:average[index]/total}))};
}
export function isPlayableTwoWayOddsPair(marketCode,outcomes,{minOdds=1.15,maxOdds=10.00}={}) {
  if(!["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"].includes(marketCode))return true;
  if(!Array.isArray(outcomes)||outcomes.length!==2)return false;
  const byCode=new Map(outcomes.map(item=>[
    String(item?.key??item?.outcomeCode??item?.selectionCode??"").toUpperCase(),
    Number(item?.oddsDecimal??item?.odds)
  ]));
  return REQUIRED_OUTCOMES[marketCode].every(code=>{
    const odds=byCode.get(code);
    return Number.isFinite(odds)&&odds>=minOdds&&odds<=maxOdds;
  });
}
export function readSportsbookRiskGuardLimits(env=process.env) {
  const names=["SPORTSBOOK_MAX_STAKE","SPORTSBOOK_MAX_MEMBER_EXPOSURE","SPORTSBOOK_MAX_MARKET_LIABILITY"];
  const values=Object.fromEntries(names.map(name=>{
    const raw=String(env[name]??"").trim(),value=/^\\d+$/.test(raw)?Number(raw):null;
    return [name,Number.isSafeInteger(value)&&value>0?value:null];
  }));
  return {configured:names.every(name=>values[name]!==null),
    maxStake:values.SPORTSBOOK_MAX_STAKE,
    maxMemberExposure:values.SPORTSBOOK_MAX_MEMBER_EXPOSURE,
    maxMarketLiability:values.SPORTSBOOK_MAX_MARKET_LIABILITY};
}
export function assertSportsbookRiskExposure({
  stake,maxStake,currentMemberExposure,newMemberExposure,maxMemberExposure,
  currentMarketLiability,newMarketLiability,maxMarketLiability
}) {
  const values=[stake,maxStake,currentMemberExposure,newMemberExposure,maxMemberExposure,
    currentMarketLiability,newMarketLiability,maxMarketLiability];
  if(!values.every(Number.isSafeInteger)||values.some(value=>value<0)||
    maxStake===0||maxMemberExposure===0||maxMarketLiability===0)fail("SPORTSBOOK_RISK_LIMIT_CONFIG_INVALID");
  if(stake>maxStake)fail("SPORTSBOOK_MAX_STAKE_EXCEEDED");
  if(currentMemberExposure+newMemberExposure>maxMemberExposure)fail("SPORTSBOOK_MAX_MEMBER_EXPOSURE_EXCEEDED");
  if(currentMarketLiability+newMarketLiability>maxMarketLiability)fail("SPORTSBOOK_MAX_MARKET_LIABILITY_EXCEEDED");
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

export function assertMarketAcceptingBets({ marketActive, eventStatus, betstopActive, oddsStatus, now = Date.now(), oddsExpiresAt }) {
  if (marketActive !== true || oddsStatus !== "ACTIVE") fail("INTERNAL_MARKET_NOT_ACTIVE");
  if (!["not_started", "scheduled"].includes(String(eventStatus).toLowerCase())) fail("INTERNAL_EVENT_NOT_PREMATCH");
  if (betstopActive === true) fail("INTERNAL_BETSTOP_ACTIVE");
  const expiry = Date.parse(oddsExpiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) fail("INTERNAL_ODDS_EXPIRED");
  return true;
}
