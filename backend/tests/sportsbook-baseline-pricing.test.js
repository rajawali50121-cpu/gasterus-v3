import test from "node:test";
import assert from "node:assert/strict";
import { buildBaselineMarkets, blendBaselineProbabilities } from "../src/sportsbook-next/baseline-pricing.js";

const eventId = "sr:sport_event:12345";
const marketKey = "regular-v1:102|1x2_half_time";
const sourceUpdatedAt = "2026-12-20T10:00:00.000Z";

function rowsForBook(bookId, odds = { home: 2.1, draw: 3.4, away: 3.8 }) {
  return Object.entries(odds).map(([outcome_type, odds_decimal]) => ({
    provider_event_id: eventId,
    provider_market_id: "102",
    provider_market_key: marketKey,
    provider_product: "oddscomparison-regular-v1",
    provider_book_id: bookId,
    outcome_type,
    odds_decimal: String(odds_decimal),
    source_updated_at: sourceUpdatedAt
  }));
}

test("Regular v1 HT 1X2 baseline is de-vigged per complete bookmaker", () => {
  const baselines = buildBaselineMarkets(rowsForBook("book-a"), {
    now: Date.parse("2026-12-20T10:01:00.000Z")
  });
  const [baseline] = baselines.get(eventId);
  assert.equal(baseline.marketCode, "SOCCER_1X2_3WAY");
  assert.equal(baseline.periodCode, "HT");
  assert.equal(baseline.bookCount, 1);
  assert.ok(Math.abs(baseline.selections.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-10);
  assert.ok(baseline.selections.every(item => item.fairProbability > 0 && item.fairProbability < 1));
});

test("incomplete bookmaker and stale baseline rows are not used", () => {
  const incomplete = rowsForBook("book-incomplete").slice(0, 2);
  const stale = rowsForBook("book-stale").map(row => ({
    ...row,
    source_updated_at: "2026-12-10T10:00:00.000Z"
  }));
  const baselines = buildBaselineMarkets([...incomplete, ...stale], {
    now: Date.parse("2026-12-20T10:01:00.000Z")
  });
  assert.equal(baselines.has(eventId), false);
});

test("internal model blend is bounded and normalized against fair baseline", () => {
  const baselineSelections = [
    { selectionCode: "HOME", fairProbability: 0.5 },
    { selectionCode: "DRAW", fairProbability: 0.3 },
    { selectionCode: "AWAY", fairProbability: 0.2 }
  ];
  const modelSelections = [
    { selectionCode: "HOME", fairProbability: 0.2 },
    { selectionCode: "DRAW", fairProbability: 0.3 },
    { selectionCode: "AWAY", fairProbability: 0.5 }
  ];
  const blended = blendBaselineProbabilities({
    baselineSelections, modelSelections, modelBlendBps: 1000
  });
  assert.ok(blended[0].fairProbability < 0.5);
  assert.ok(blended[2].fairProbability > 0.2);
  assert.ok(Math.abs(blended.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-10);
  assert.throws(() => blendBaselineProbabilities({
    baselineSelections, modelSelections, modelBlendBps: 5001
  }), { message: "ODDS_COMPARISON_BLEND_INPUT_INVALID" });
});
