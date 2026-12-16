import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBaselineMarkets,
  blendBaselineProbabilities
} from "../src/sportsbook-next/baseline-pricing.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const EVENT = "sr:sport_event:900001";
const timestamp = new Date(NOW - 60_000).toISOString();

function row(marketId, marketKey, bookId, outcomeType, odds, extras = {}) {
  return {
    provider_event_id: EVENT,
    provider_market_id: marketId,
    provider_market_key: marketKey,
    provider_book_id: bookId,
    outcome_type: outcomeType,
    odds_decimal: String(odds),
    source_updated_at: timestamp,
    ...extras
  };
}

test("FT 1X2 baseline de-vigs complete bookmaker books and aggregates fair probabilities", () => {
  const rows = [
    row("sr:market:1", "sr:market:1|1x2", "book-a", "home", 2.0),
    row("sr:market:1", "sr:market:1|1x2", "book-a", "draw", 3.2),
    row("sr:market:1", "sr:market:1|1x2", "book-a", "away", 4.0),
    row("sr:market:1", "sr:market:1|1x2", "book-b", "home", 2.1),
    row("sr:market:1", "sr:market:1|1x2", "book-b", "draw", 3.1),
    row("sr:market:1", "sr:market:1|1x2", "book-b", "away", 3.9)
  ];
  const markets = buildBaselineMarkets(rows, { now: NOW });
  const baseline = markets.get(EVENT)?.[0];
  assert.equal(baseline.marketCode, "SOCCER_1X2_3WAY");
  assert.equal(baseline.periodCode, "FT");
  assert.equal(baseline.lineValue, null);
  assert.equal(baseline.bookCount, 2);
  assert.equal(Date.parse(baseline.validUntil), Date.parse(timestamp) + 6 * 60 * 60 * 1000);
  assert.deepEqual(baseline.selections.map(item => item.selectionCode), ["HOME", "DRAW", "AWAY"]);
  assert.ok(Math.abs(baseline.selections.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-12);
});

test("Asian Handicap keeps distinct specifier lines and normalizes opposite outcome lines", () => {
  const marketKey = "sr:market:16|Asian Handicap|hcp=-0.5";
  const rows = [
    row("sr:market:16", marketKey, "book-a", "home", 1.91, { line_value: "-0.5", specifiers: "hcp=-0.5" }),
    row("sr:market:16", marketKey, "book-a", "away", 1.95, { line_value: "0.5", specifiers: "hcp=-0.5" })
  ];
  const baseline = buildBaselineMarkets(rows, { now: NOW }).get(EVENT)?.[0];
  assert.equal(baseline.marketCode, "SOCCER_ASIAN_HANDICAP_2WAY");
  assert.equal(baseline.lineValue, -0.5);
  assert.deepEqual(baseline.selections.map(item => item.selectionCode), ["HOME_HANDICAP", "AWAY_HANDICAP"]);
  assert.equal(baseline.bookCount, 1);
});

test("Over/Under resolves its line from market specifiers when outcome line is absent", () => {
  const marketKey = "sr:market:18|Total|total=2.5";
  const rows = [
    row("sr:market:18", marketKey, "book-a", "over", 1.9, { line_value: null, specifiers: "total=2.5" }),
    row("sr:market:18", marketKey, "book-a", "under", 1.95, { line_value: null, specifiers: "total=2.5" })
  ];
  const baseline = buildBaselineMarkets(rows, { now: NOW }).get(EVENT)?.[0];
  assert.equal(baseline.marketCode, "SOCCER_TOTALS_2WAY");
  assert.equal(baseline.lineValue, 2.5);
  assert.deepEqual(baseline.selections.map(item => item.selectionCode), ["OVER", "UNDER"]);
});

test("Regular v1 market 102 maps to HT 1X2 with its own freshness window", () => {
  const oldTimestamp = new Date(NOW - 70 * 60 * 60 * 1000).toISOString();
  const rows = [
    row("102", "regular-v1:102|1x2_half_time", "book-a", "home", 2.1, {
      provider_product: "oddscomparison-regular-v1", source_updated_at: oldTimestamp
    }),
    row("102", "regular-v1:102|1x2_half_time", "book-a", "draw", 2.9, {
      provider_product: "oddscomparison-regular-v1", source_updated_at: oldTimestamp
    }),
    row("102", "regular-v1:102|1x2_half_time", "book-a", "away", 4.2, {
      provider_product: "oddscomparison-regular-v1", source_updated_at: oldTimestamp
    })
  ];
  const baseline = buildBaselineMarkets(rows, {
    now: NOW, prematchMaxAgeMs: 6 * 60 * 60 * 1000, regularMaxAgeMs: 78 * 60 * 60 * 1000
  }).get(EVENT)?.[0];
  assert.equal(baseline.periodCode, "HT");
  assert.equal(baseline.marketCode, "SOCCER_1X2_3WAY");
  assert.equal(baseline.source, "ODDS_COMPARISON_REGULAR_V1");
  assert.equal(Date.parse(baseline.validUntil), Date.parse(oldTimestamp) + 78 * 60 * 60 * 1000);
});

test("stale FT prices, incomplete books and unsupported provider markets fail closed", () => {
  const stale = new Date(NOW - 7 * 60 * 60 * 1000).toISOString();
  const rows = [
    row("sr:market:1", "sr:market:1|1x2", "stale", "home", 2.0, { source_updated_at: stale }),
    row("sr:market:1", "sr:market:1|1x2", "stale", "draw", 3.0, { source_updated_at: stale }),
    row("sr:market:1", "sr:market:1|1x2", "stale", "away", 4.0, { source_updated_at: stale }),
    row("sr:market:1", "sr:market:1|1x2", "incomplete", "home", 2.0),
    row("sr:market:1", "sr:market:1|1x2", "incomplete", "draw", 3.0),
    row("sr:market:60", "sr:market:60|HT", "unknown", "home", 2.0)
  ];
  assert.equal(buildBaselineMarkets(rows, { now: NOW }).size, 0);
});

test("model blend is bounded, normalized and requires a complete matching model", () => {
  const baselineSelections = [
    { selectionCode: "HOME", fairProbability: 0.5 },
    { selectionCode: "DRAW", fairProbability: 0.25 },
    { selectionCode: "AWAY", fairProbability: 0.25 }
  ];
  const modelSelections = [
    { key: "HOME", fairProbability: 0.6 },
    { key: "DRAW", fairProbability: 0.2 },
    { key: "AWAY", fairProbability: 0.2 }
  ];
  const baselineOnly = blendBaselineProbabilities({ baselineSelections });
  assert.deepEqual(baselineOnly, baselineSelections);
  const blended = blendBaselineProbabilities({ baselineSelections, modelSelections, modelBlendBps: 1000 });
  assert.ok(Math.abs(blended.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-12);
  assert.ok(Math.abs(blended[0].fairProbability - 0.51) < 1e-12);
  assert.throws(() => blendBaselineProbabilities({
    baselineSelections, modelSelections: [], modelBlendBps: 1000
  }), /ODDS_COMPARISON_MODEL_BLEND_UNAVAILABLE/);
  assert.throws(() => blendBaselineProbabilities({
    baselineSelections, modelSelections, modelBlendBps: 5001
  }), /ODDS_COMPARISON_BLEND_INPUT_INVALID/);
});
