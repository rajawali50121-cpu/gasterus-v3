const SCALE = 1_000_000n;
const HALF = SCALE / 2n;

const SUPPORTED_RULES = Object.freeze({
  SOCCER_1X2_3WAY: "SOCCER_1X2_3WAY",
  SOCCER_ASIAN_HANDICAP_2WAY: "SOCCER_ASIAN_HANDICAP_2WAY",
  SOCCER_TOTALS_2WAY: "SOCCER_TOTALS_2WAY"
});

function parseFixed(value, code) {
  const match = /^([+-]?)(\d+)(?:\.(\d{1,6}))?$/.exec(String(value ?? "").trim());
  if (!match) throw new TypeError(code);
  const amount = BigInt(match[2]) * SCALE + BigInt((match[3] || "").padEnd(6, "0") || "0");
  return match[1] === "-" ? -amount : amount;
}

function floorDiv(value, divisor) {
  let quotient = value / divisor;
  if (value < 0n && value % divisor !== 0n) quotient -= 1n;
  return quotient;
}

function splitQuarterLine(line) {
  if (line % HALF === 0n) return [line];
  const lower = floorDiv(line, HALF) * HALF;
  const upper = lower + HALF;
  if (line - lower !== HALF / 2n) throw new TypeError("SPORTSBOOK_SETTLEMENT_LINE_INVALID");
  return [lower, upper];
}

function compare(value) {
  return value > 0n ? "WON" : value < 0n ? "LOST" : "PUSH";
}

function combineSplitResults(results) {
  if (results.length === 1) return results[0];
  if (results[0] === results[1]) return results[0];
  if (results.includes("WON") && results.includes("PUSH")) return "HALF_WON";
  if (results.includes("LOST") && results.includes("PUSH")) return "HALF_LOST";
  throw new TypeError("SPORTSBOOK_SETTLEMENT_SPLIT_INVALID");
}

export function evaluateSoccerMarketLeg({ marketCode, settlementRule, outcomeCode, lineValue, result }) {
  if (result?.verified !== true || result?.isFinal !== true) return null;
  if (!Object.values(SUPPORTED_RULES).includes(marketCode) || marketCode !== settlementRule) return null;
  const status = String(result.status || "").toLowerCase();
  if (status === "cancelled") return "VOID";
  if (!Number.isInteger(result.homeScore) || result.homeScore < 0 ||
      !Number.isInteger(result.awayScore) || result.awayScore < 0) return null;

  const selection = String(outcomeCode || "").toUpperCase();
  if (marketCode === SUPPORTED_RULES.SOCCER_1X2_3WAY &&
      settlementRule === SUPPORTED_RULES.SOCCER_1X2_3WAY) {
    const winner = result.homeScore > result.awayScore ? "HOME"
      : result.homeScore < result.awayScore ? "AWAY" : "DRAW";
    if (!["HOME", "DRAW", "AWAY"].includes(selection)) return null;
    return selection === winner ? "WON" : "LOST";
  }

  if (marketCode === SUPPORTED_RULES.SOCCER_ASIAN_HANDICAP_2WAY &&
      settlementRule === SUPPORTED_RULES.SOCCER_ASIAN_HANDICAP_2WAY) {
    if (!["HOME_HANDICAP", "AWAY_HANDICAP"].includes(selection)) return null;
    const handicap = parseFixed(lineValue, "SPORTSBOOK_SETTLEMENT_LINE_INVALID");
    const margin = selection === "HOME_HANDICAP"
      ? BigInt(result.homeScore - result.awayScore) * SCALE
      : BigInt(result.awayScore - result.homeScore) * SCALE;
    return combineSplitResults(splitQuarterLine(handicap).map(line => compare(margin + line)));
  }

  if (marketCode === SUPPORTED_RULES.SOCCER_TOTALS_2WAY &&
      settlementRule === SUPPORTED_RULES.SOCCER_TOTALS_2WAY) {
    if (!["OVER", "UNDER"].includes(selection)) return null;
    const total = BigInt(result.homeScore + result.awayScore) * SCALE;
    const line = parseFixed(lineValue, "SPORTSBOOK_SETTLEMENT_LINE_INVALID");
    return combineSplitResults(splitQuarterLine(line).map(part => {
      const comparison = compare(total - part);
      return selection === "OVER"
        ? comparison
        : comparison === "WON" ? "LOST" : comparison === "LOST" ? "WON" : "PUSH";
    }));
  }

  return null;
}

export function calculateTicketPayout(stake, legs) {
  if (!Number.isSafeInteger(stake) || stake <= 0 || !Array.isArray(legs) || legs.length === 0) {
    throw new TypeError("SPORTSBOOK_PAYOUT_INPUT_INVALID");
  }
  const multipliers = legs.map(leg => {
    const status = String(leg.resultStatus || "").toUpperCase();
    const odds = parseFixed(leg.acceptedOdds ?? leg.accepted_odds, "SPORTSBOOK_ODDS_INVALID");
    if (odds <= SCALE) throw new TypeError("SPORTSBOOK_ODDS_INVALID");
    if (status === "LOST") return 0n;
    if (status === "VOID" || status === "PUSH") return SCALE;
    if (status === "HALF_LOST") return HALF;
    if (status === "WON") return odds;
    if (status === "HALF_WON") return (odds + SCALE) / 2n;
    throw new TypeError("SPORTSBOOK_RESULT_STATUS_INVALID");
  });
  const product = multipliers.reduce((value, multiplier) => value * multiplier, 1n);
  const combined = product / (SCALE ** BigInt(multipliers.length - 1));
  const payout = (BigInt(stake) * combined) / SCALE;
  if (payout > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("SPORTSBOOK_PAYOUT_LIMIT");
  return Number(payout);
}

export function evaluateTicketStatus(statuses, { stake, payout } = {}) {
  if (!Array.isArray(statuses) || statuses.length === 0 ||
      statuses.some(status => !["WON", "LOST", "VOID", "PUSH", "HALF_WON", "HALF_LOST"].includes(status))) return null;
  if (!Number.isSafeInteger(stake) || stake <= 0 || !Number.isSafeInteger(payout) || payout < 0) return null;
  if (statuses.every(status => status === "VOID")) return "VOID";
  if (payout < stake) return "LOST";
  if (payout === stake) return "PUSH";
  return "WON";
}

export const __sportsbookSettlementRules = { SCALE, SUPPORTED_RULES };
