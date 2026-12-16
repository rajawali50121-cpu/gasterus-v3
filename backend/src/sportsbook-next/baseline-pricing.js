import { query } from "../db.js";

const MARKET_DEFINITIONS = Object.freeze({
  "sr:market:1": { marketCode: "SOCCER_1X2_3WAY", periodCode: "FT", selections: ["HOME", "DRAW", "AWAY"] },
  "sr:market:16": { marketCode: "SOCCER_ASIAN_HANDICAP_2WAY", periodCode: "FT", selections: ["HOME_HANDICAP", "AWAY_HANDICAP"] },
  "sr:market:18": { marketCode: "SOCCER_TOTALS_2WAY", periodCode: "FT", selections: ["OVER", "UNDER"] },
  "102": { marketCode: "SOCCER_1X2_3WAY", periodCode: "HT", selections: ["HOME", "DRAW", "AWAY"] }
});

function parseNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSpecifiers(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return {};
  const raw = value.trim();
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  const result = {};
  for (const part of raw.split(/[|&,;]/)) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return result;
}

function specifierNumber(specifiers, names) {
  for (const name of names) {
    const value = parseNumber(specifiers?.[name]);
    if (value !== null) return value;
  }
  return null;
}

function selectionCode(marketCode, rawType) {
  const type = String(rawType || "").trim().toLowerCase();
  if (marketCode === "SOCCER_1X2_3WAY") {
    return ({ home: "HOME", draw: "DRAW", away: "AWAY" })[type] || null;
  }
  if (marketCode === "SOCCER_ASIAN_HANDICAP_2WAY") {
    return ({ home: "HOME_HANDICAP", home_handicap: "HOME_HANDICAP",
      away: "AWAY_HANDICAP", away_handicap: "AWAY_HANDICAP" })[type] || null;
  }
  if (marketCode === "SOCCER_TOTALS_2WAY") {
    return ({ over: "OVER", under: "UNDER" })[type] || null;
  }
  return null;
}

function resolveLine(row, definition, code, specifiers) {
  if (definition.marketCode === "SOCCER_1X2_3WAY") return null;
  const outcomeLine = parseNumber(row.line_value);
  if (definition.marketCode === "SOCCER_ASIAN_HANDICAP_2WAY") {
    if (outcomeLine !== null) return code === "AWAY_HANDICAP" ? -outcomeLine : outcomeLine;
    return specifierNumber(specifiers, ["hcp", "handicap", "line"]);
  }
  return outcomeLine ?? specifierNumber(specifiers, ["total", "totals", "line"]);
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function fairBookProbabilities(book, expected) {
  const odds = expected.map(code => book.get(code));
  if (odds.some(value => !Number.isFinite(value) || value <= 1)) return null;
  const implied = odds.map(value => 1 / value);
  const total = implied.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Object.fromEntries(expected.map((code, index) => [code, implied[index] / total]));
}

function marketIdentity(row) {
  const providerMarketId = String(row.provider_market_id || "");
  const providerMarketKey = String(row.provider_market_key || "");
  const regularV1 = providerMarketKey.startsWith("regular-v1:") ||
    row.provider_product === "oddscomparison-regular-v1";
  if (regularV1 && providerMarketId !== "102") return null;
  if (!regularV1 && providerMarketId === "102") return null;
  const definition = MARKET_DEFINITIONS[providerMarketId];
  if (!definition) return null;
  if (definition.periodCode === "HT" && !regularV1) return null;
  if (definition.periodCode === "FT" && regularV1) return null;
  return { ...definition, source: regularV1 ? "ODDS_COMPARISON_REGULAR_V1" : "ODDS_COMPARISON_PREMATCH_V2" };
}

export function buildBaselineMarkets(rows, {
  now = Date.now(),
  prematchMaxAgeMs = 6 * 60 * 60 * 1000,
  regularMaxAgeMs = 78 * 60 * 60 * 1000
} = {}) {
  if (!Array.isArray(rows) || !Number.isFinite(now) ||
      !Number.isSafeInteger(prematchMaxAgeMs) || prematchMaxAgeMs < 1 ||
      !Number.isSafeInteger(regularMaxAgeMs) || regularMaxAgeMs < 1) {
    throw new TypeError("ODDS_COMPARISON_BASELINE_INPUT_INVALID");
  }
  const groups = new Map();
  for (const row of rows) {
    const identity = marketIdentity(row);
    if (!identity) continue;
    const timestamp = Date.parse(String(row.source_updated_at || ""));
    const maxAgeMs = identity.source === "ODDS_COMPARISON_REGULAR_V1" ? regularMaxAgeMs : prematchMaxAgeMs;
    if (!Number.isFinite(timestamp) || timestamp > now + 60_000 || now - timestamp > maxAgeMs) continue;
    const code = selectionCode(identity.marketCode, row.outcome_type);
    if (!code) continue;
    const specifiers = parseSpecifiers(row.specifiers);
    const lineValue = resolveLine(row, identity, code, specifiers);
    if (identity.marketCode !== "SOCCER_1X2_3WAY" &&
        (!Number.isFinite(lineValue) || Math.abs(lineValue) > 20)) continue;
    const odds = parseNumber(row.odds_decimal);
    if (!Number.isFinite(odds) || odds <= 1 || odds > 1000) continue;
    const normalizedLine = lineValue === null ? null : Number(lineValue.toFixed(4));
    const groupKey = [
      row.provider_event_id, identity.marketCode, identity.periodCode,
      normalizedLine === null ? "NULL" : normalizedLine.toFixed(4)
    ].join("|");
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        providerEventId: row.provider_event_id,
        marketCode: identity.marketCode,
        periodCode: identity.periodCode,
        lineValue: normalizedLine,
        source: identity.source,
        books: new Map(),
        providerMarketKeys: new Set(),
        sourceUpdatedAt: timestamp
      };
      groups.set(groupKey, group);
    }
    group.sourceUpdatedAt = Math.max(group.sourceUpdatedAt, timestamp);
    group.providerMarketKeys.add(String(row.provider_market_key));
    const bookId = String(row.provider_book_id || "");
    if (!bookId) continue;
    if (!group.books.has(bookId)) group.books.set(bookId, new Map());
    const book = group.books.get(bookId);
    if (!book.has(code)) book.set(code, odds);
  }

  const result = new Map();
  for (const group of groups.values()) {
    const definitionKey = group.periodCode === "HT" ? "102" :
      group.marketCode === "SOCCER_1X2_3WAY" ? "sr:market:1" :
      group.marketCode === "SOCCER_ASIAN_HANDICAP_2WAY" ? "sr:market:16" : "sr:market:18";
    const expected = MARKET_DEFINITIONS[definitionKey].selections;
    const completeBooks = [...group.books.values()]
      .map(book => fairBookProbabilities(book, expected))
      .filter(Boolean);
    if (!completeBooks.length) continue;
    const medians = Object.fromEntries(expected.map(code => [
      code, median(completeBooks.map(book => book[code]))
    ]));
    const total = Object.values(medians).reduce((sum, value) => sum + value, 0);
    if (!Number.isFinite(total) || total <= 0) continue;
    const baseline = {
      providerEventId: group.providerEventId,
      marketCode: group.marketCode,
      periodCode: group.periodCode,
      lineValue: group.lineValue,
      source: group.source,
      sourceUpdatedAt: new Date(group.sourceUpdatedAt).toISOString(),
      validUntil: new Date(group.sourceUpdatedAt +
        (group.source === "ODDS_COMPARISON_REGULAR_V1" ? regularMaxAgeMs : prematchMaxAgeMs)).toISOString(),
      providerMarketKeys: [...group.providerMarketKeys].sort(),
      bookCount: completeBooks.length,
      selections: expected.map(selectionCode => ({
        selectionCode,
        fairProbability: medians[selectionCode] / total
      }))
    };
    if (!result.has(group.providerEventId)) result.set(group.providerEventId, []);
    result.get(group.providerEventId).push(baseline);
  }
  for (const markets of result.values()) {
    markets.sort((left, right) =>
      left.periodCode.localeCompare(right.periodCode) ||
      left.marketCode.localeCompare(right.marketCode) ||
      (left.lineValue ?? -Infinity) - (right.lineValue ?? -Infinity)
    );
  }
  return result;
}

export function blendBaselineProbabilities({
  baselineSelections,
  modelSelections = [],
  modelBlendBps = 0
}) {
  if (!Array.isArray(baselineSelections) || !Number.isSafeInteger(modelBlendBps) ||
      modelBlendBps < 0 || modelBlendBps > 5000) {
    throw new TypeError("ODDS_COMPARISON_BLEND_INPUT_INVALID");
  }
  const baseline = new Map(baselineSelections.map(item => [
    String(item.selectionCode || item.key || "").toUpperCase(), Number(item.fairProbability)
  ]));
  if (!baseline.size || [...baseline.values()].some(value => !Number.isFinite(value) || value <= 0 || value >= 1)) {
    throw new Error("ODDS_COMPARISON_BASELINE_INVALID");
  }
  const model = new Map((Array.isArray(modelSelections) ? modelSelections : []).map(item => [
    String(item.selectionCode || item.key || "").toUpperCase(), Number(item.fairProbability)
  ]));
  const weight = modelBlendBps / 10_000;
  const blended = [...baseline.entries()].map(([code, baselineProbability]) => {
    const modelProbability = model.get(code);
    if (weight > 0 && (!Number.isFinite(modelProbability) || modelProbability <= 0 || modelProbability >= 1)) {
      throw new Error("ODDS_COMPARISON_MODEL_BLEND_UNAVAILABLE");
    }
    return {
      selectionCode: code,
      fairProbability: weight === 0
        ? baselineProbability
        : baselineProbability * (1 - weight) + modelProbability * weight
    };
  });
  const total = blended.reduce((sum, item) => sum + item.fairProbability, 0);
  if (!Number.isFinite(total) || total <= 0) throw new Error("ODDS_COMPARISON_BLEND_INVALID");
  return blended.map(item => ({ ...item, fairProbability: item.fairProbability / total }));
}

export async function loadOddsComparisonBaseline(eventIds, options = {}) {
  const ids = [...new Set((Array.isArray(eventIds) ? eventIds : [])
    .filter(value => typeof value === "string" && /^sr:sport_event:\d+$/.test(value)))];
  if (!ids.length) return new Map();
  const prematchMaxAgeMs = options.prematchMaxAgeMs ?? 6 * 60 * 60 * 1000;
  const regularMaxAgeMs = options.regularMaxAgeMs ?? 78 * 60 * 60 * 1000;
  const maxAgeMs = Math.max(prematchMaxAgeMs, regularMaxAgeMs);
  const result = await query(
    "SELECT m.provider_event_id,m.provider_market_id,m.provider_market_key, " +
    "m.provider_payload->>'specifiers' AS specifiers, " +
    "m.provider_payload->>'providerProduct' AS provider_product, " +
    "p.provider_book_id,p.outcome_type,p.odds_decimal::text AS odds_decimal, " +
    "p.line_value,p.source_updated_at " +
    "FROM sportsbook_v2_markets m JOIN sportsbook_v2_prices p " +
    "ON p.provider_event_id=m.provider_event_id AND p.provider_market_key=m.provider_market_key " +
    "WHERE m.provider_event_id=ANY($1::text[]) " +
    "AND m.provider_market_id=ANY($3::text[]) " +
    "AND m.is_active=TRUE AND m.is_live=FALSE AND p.is_active=TRUE " +
    "AND p.source_updated_at >= now()-($2::bigint * interval '1 millisecond') " +
    "AND p.source_updated_at <= now()+interval '60 seconds' " +
    "ORDER BY p.source_updated_at DESC",
    [ids, maxAgeMs, ["sr:market:1", "sr:market:16", "sr:market:18", "102"]]
  );
  return buildBaselineMarkets(result.rows || [], { ...options, prematchMaxAgeMs, regularMaxAgeMs });
}
