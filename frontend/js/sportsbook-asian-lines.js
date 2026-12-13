const HANDICAP_MARKET_IDS = new Set(["sr:market:16", "sr:market:66"]);
const TOTAL_MARKET_IDS = new Set(["sr:market:18", "sr:market:68"]);

function normalizedToken(value) {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
}

export function isAsianLineMarket(market, expectedType = null) {
  const id = String(market?.id || "");
  const category = normalizedToken(market?.category);
  const marketType = normalizedToken(market?.marketType);
  const settlementRule = normalizedToken(market?.settlementRule);
  const metadata = [category, marketType, settlementRule].join(" ");

  const isHandicap = HANDICAP_MARKET_IDS.has(id) ||
    /asian_handicap|handicap_asian/.test(metadata);
  const isTotal = TOTAL_MARKET_IDS.has(id) ||
    /asian_total|total_asian|over_under|totals/.test(metadata);

  if (expectedType === "handicap") return isHandicap;
  if (expectedType === "total") return isTotal;
  return isHandicap || isTotal;
}

export function formatAsianLine(value, { signed = true } = {}) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;

  const scaled = Math.abs(number) * 4;
  const quarterUnits = Math.round(scaled);
  if (Math.abs(scaled - quarterUnits) > 1e-8) return String(value);

  const whole = Math.floor(quarterUnits / 4);
  const remainder = quarterUnits % 4;
  let magnitude;
  if (remainder === 0) magnitude = String(whole);
  else if (remainder === 2) magnitude = `${whole}.5`;
  else if (remainder === 1) magnitude = `${whole}/${whole + 0.5}`;
  else magnitude = `${whole + 0.5}/${whole + 1}`;

  if (!signed || number === 0) return magnitude;
  return number < 0 ? `-${magnitude}` : `+${magnitude}`;
}

function outcomeType(outcome, handicap) {
  const type = normalizedToken(outcome?.type);
  if (handicap && type === "home") return "home_handicap";
  if (handicap && type === "away") return "away_handicap";
  return type;
}

export function selectMainAndAlternativeLines(market, book) {
  if (!isAsianLineMarket(market)) return { mainLine: null, alternativeLines: [] };

  const handicap = isAsianLineMarket(market, "handicap");
  const types = handicap ? ["home_handicap", "away_handicap"] : ["over", "under"];
  const groups = new Map();

  for (const outcome of Array.isArray(book?.outcomes) ? book.outcomes : []) {
    const type = outcomeType(outcome, handicap);
    const odds = Number(outcome?.oddsDecimal);
    if (outcome?.line == null || String(outcome.line).trim() === "") continue;
    const line = Number(outcome.line);
    if (!types.includes(type) || !Number.isFinite(odds) || odds <= 1 || !Number.isFinite(line)) continue;

    const key = (Math.round(Math.abs(line) * 1e6) / 1e6).toFixed(6);
    if (!groups.has(key)) groups.set(key, { line: Math.abs(line), outcomes: {} });
    groups.get(key).outcomes[type] = outcome;
  }

  const candidates = [];
  for (const group of groups.values()) {
    const first = group.outcomes[types[0]];
    const second = group.outcomes[types[1]];
    if (!first || !second) continue;

    const oddsA = Number(first.oddsDecimal);
    const oddsB = Number(second.oddsDecimal);
    const probabilityA = 1 / oddsA;
    const probabilityB = 1 / oddsB;
    const balanceScore =
      Math.abs(oddsA - 2) +
      Math.abs(oddsB - 2) +
      Math.abs(probabilityA - probabilityB);

    candidates.push({
      line: group.line,
      outcomes: [first, second],
      balanceScore
    });
  }

  candidates.sort((a, b) => a.balanceScore - b.balanceScore || a.line - b.line);
  return {
    mainLine: candidates[0] || null,
    alternativeLines: candidates.slice(1)
  };
}
