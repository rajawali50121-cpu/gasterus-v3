import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMarketPublicationGate } from "../src/sportsbook-next/market-publication-gate.js";

const now = Date.parse("2026-12-26T12:00:00.000Z");
const evidence = {
  source: "ODDS_COMPARISON_REGULAR_V1",
  providerEventId: "sr:sport_event:12345",
  marketCode: "SOCCER_1X2_3WAY",
  periodCode: "FT",
  lineValue: null,
  sourceUpdatedAt: new Date(now - 60_000).toISOString(),
  validUntil: new Date(now + 60 * 60_000).toISOString(),
  providerMarketKeys: ["regular-v1:2|3way"],
  bookCount: 3,
  modelBlendBps: 0,
  maxProbabilityDelta: 0.04
};
const expectedMarket = {
  providerEventId: "sr:sport_event:12345",
  marketCode: "SOCCER_1X2_3WAY",
  periodCode: "FT",
  lineValue: null
};

test("market publication remains closed when its independent flag is absent", () => {
  assert.deepEqual(evaluateMarketPublicationGate({}), {
    allowed: false,
    reason: "MARKET_PUBLICATION_FLAG_DISABLED"
  });
  assert.equal(evaluateMarketPublicationGate({
    publicationEnabled: false,
    providerBaselineEvidence: evidence,
    expectedMarket
  }).allowed, false);
});

test("publication flag alone cannot bypass missing pricing evidence", () => {
  assert.deepEqual(evaluateMarketPublicationGate({
    publicationEnabled: true,
    now
  }), {
    allowed: false,
    reason: "VALIDATED_PRICING_EVIDENCE_UNAVAILABLE"
  });
});

test("complete fresh multi-book baseline with bounded model delta opens one matching market", () => {
  assert.deepEqual(evaluateMarketPublicationGate({
    publicationEnabled: true,
    providerBaselineEvidence: evidence,
    expectedMarket,
    now
  }), {
    allowed: true,
    evidence: "PROVIDER_BASELINE",
    bookCount: 3,
    maxProbabilityDelta: 0.04
  });
});

test("stale, future, incomplete, single-book, blended, or divergent evidence fails closed", () => {
  const invalid = [
    {...evidence, sourceUpdatedAt: new Date(now - 79 * 60 * 60_000).toISOString()},
    {...evidence, sourceUpdatedAt: new Date(now + 61_000).toISOString()},
    {...evidence, validUntil: new Date(now + 20_000).toISOString()},
    {...evidence, bookCount: 1},
    {...evidence, modelBlendBps: 100},
    {...evidence, maxProbabilityDelta: 0.10001},
    {...evidence, providerMarketKeys: []},
    {...evidence, providerEventId: "sr:competitor:123"}
  ];
  for (const providerBaselineEvidence of invalid) {
    assert.equal(evaluateMarketPublicationGate({
      publicationEnabled: true, providerBaselineEvidence, expectedMarket, now
    }).allowed, false);
  }
});

test("evidence cannot be replayed for a different fixture, market, period, or line", () => {
  for (const mismatch of [
    {providerEventId:"sr:sport_event:99999"},
    {marketCode:"SOCCER_TOTALS_2WAY"},
    {periodCode:"HT"},
    {lineValue:2.5}
  ]) {
    assert.equal(evaluateMarketPublicationGate({
      publicationEnabled:true,
      providerBaselineEvidence:evidence,
      expectedMarket:{...expectedMarket,...mismatch},
      now
    }).allowed,false);
  }
});

test("truthy non-boolean publication values cannot open publication", () => {
  assert.equal(evaluateMarketPublicationGate({
    publicationEnabled:"true", providerBaselineEvidence:evidence, expectedMarket, now
  }).allowed,false);
});
