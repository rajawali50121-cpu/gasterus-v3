import test from "node:test";
import assert from "node:assert/strict";
import { resolveProviderMarket, resolveProviderOutcome } from "../src/sportsbook-next/market-catalog.js";
import { normalizeSoccerResult, normalizeSoccerResults } from "../src/sportsbook-next/results.js";
import { evaluateSoccerMarketLeg, evaluateTicketStatus, calculateTicketPayout } from "../src/sportsbook-next/settlement-rules.js";

const mapping = {
  sportId: "sr:sport:1",
  providerMarketId: "sr:market:1",
  providerMarketName: "1x2",
  periodCode: "FT",
  marketCode: "SOCCER_1X2_3WAY",
  settlementRule: "SOCCER_1X2_3WAY",
  mappingStatus: "VERIFIED",
  enabled: true,
  mappingVersion: 1,
  outcomes: { HOME: "HOME", DRAW: "DRAW", AWAY: "AWAY" }
};

test("provider market mapping requires exact sport, market ID, name and period", () => {
  const resolved = resolveProviderMarket({
    sportId: "sr:sport:1", providerMarketId: "sr:market:1",
    providerMarketName: "1x2", periodCode: "FT", mappings: [mapping]
  });
  assert.equal(resolved.status, "MAPPED");
  assert.equal(resolved.bettable, true);
  assert.equal(resolved.marketCode, "SOCCER_1X2_3WAY");
  const wrongPeriod = resolveProviderMarket({
    sportId: "sr:sport:1", providerMarketId: "sr:market:1",
    providerMarketName: "1x2", periodCode: "HT", mappings: [mapping]
  });
  assert.equal(wrongPeriod.status, "UNMAPPED");
  assert.equal(wrongPeriod.bettable, false);
});

test("unverified or disabled provider market mappings can never be bettable", () => {
  const resolved = resolveProviderMarket({
    sportId: mapping.sportId, providerMarketId: mapping.providerMarketId,
    providerMarketName: mapping.providerMarketName, periodCode: mapping.periodCode,
    mappings: [{ ...mapping, mappingStatus: "PENDING", enabled: true }]
  });
  assert.equal(resolved.bettable, false);
  assert.equal(resolveProviderOutcome({ outcomeType: "HOME", mapping: resolved }).bettable, false);
});

test("market resolver accepts exact PostgreSQL snake_case mapping rows", () => {
  const row = {
    sport_id: mapping.sportId, provider_market_id: mapping.providerMarketId,
    provider_market_name: mapping.providerMarketName, period_code: mapping.periodCode,
    market_code: mapping.marketCode, settlement_rule: mapping.settlementRule,
    mapping_status: "VERIFIED", enabled: true, mapping_version: 2, outcomes: mapping.outcomes
  };
  const resolved = resolveProviderMarket({
    sportId: mapping.sportId, providerMarketId: mapping.providerMarketId,
    providerMarketName: mapping.providerMarketName, periodCode: mapping.periodCode, mappings: [row]
  });
  assert.equal(resolved.bettable, true);
  assert.equal(resolved.mappingVersion, 2);
  assert.equal(resolveProviderOutcome({ outcomeType: "HOME", mapping: resolved }).outcomeCode, "HOME");
});

test("provider outcome mapping is explicit and rejects unknown outcome types", () => {
  const resolved = resolveProviderMarket({
    sportId: mapping.sportId, providerMarketId: mapping.providerMarketId,
    providerMarketName: mapping.providerMarketName, periodCode: mapping.periodCode, mappings: [mapping]
  });
  assert.deepEqual(resolveProviderOutcome({ outcomeType: "home", mapping: resolved }),
    { status: "MAPPED", bettable: true, outcomeCode: "HOME" });
  assert.equal(resolveProviderOutcome({ outcomeType: "unknown", mapping: resolved }).bettable, false);
});

test("closed soccer results remain verifiable when optional provider generated_at is absent", () => {
  const live = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:10" },
    sport_event_status: { status: "live", home_score: 1, away_score: 0, home_normaltime_score: 1, away_normaltime_score: 0 }
  }, { generatedAt: "2026-11-25T01:00:00Z" });
  assert.equal(live.isFinal, false);
  assert.equal(live.verified, false);
  const final = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:10" },
    sport_event_status: { status: "closed", home_score: 4, away_score: 2, home_normaltime_score: 1, away_normaltime_score: 2 }
  }, { generatedAt: "2026-11-25T01:00:00Z" });
  assert.equal(final.isFinal, true);
  assert.equal(final.verified, true);
  assert.equal(final.homeScore, 1);
  assert.equal(final.awayScore, 2);
  assert.equal(final.totalHomeScore, 4);
  assert.equal(final.totalAwayScore, 2);
  const noTimestamp = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:10" },
    sport_event_status: { status: "closed", home_score: 2, away_score: 1, home_normaltime_score: 2, away_normaltime_score: 1 }
  });
  assert.equal(noTimestamp.providerGeneratedAt, null);
  assert.equal(noTimestamp.verified, true);
  assert.equal(noTimestamp.scorePeriod, "NORMAL_TIME");
  assert.ok(noTimestamp.receivedAt);
  const missingNormalTime = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:11" },
    sport_event_status: { status: "closed", home_score: 2, away_score: 1 }
  });
  assert.equal(missingNormalTime.verified, false);
  assert.equal(missingNormalTime.reviewRequired, true);
});

test("result feed validates its root shape and event identity", () => {
  assert.throws(() => normalizeSoccerResults({ summaries: {} }), /SPORTRADAR_RESULTS_SHAPE_INVALID/);
  assert.throws(() => normalizeSoccerResult({ sport_event: { id: "bad" }, sport_event_status: {} }), /SPORTRADAR_RESULT_EVENT_ID_INVALID/);
});

test("settlement grades only supported verified Soccer FT markets", () => {
  const result = { status: "closed", homeScore: 2, awayScore: 1, isFinal: true, verified: true };
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_1X2_3WAY", settlementRule: "SOCCER_1X2_3WAY",
    outcomeCode: "HOME", result
  }), "WON");
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_1X2_3WAY", settlementRule: "SOCCER_1X2_3WAY",
    outcomeCode: "DRAW", result
  }), "LOST");
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "UNMAPPED", settlementRule: "UNMAPPED", outcomeCode: "HOME",
    result: { ...result, status: "cancelled" }
  }), null);
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_1X2_3WAY", settlementRule: "SOCCER_1X2_3WAY",
    outcomeCode: "HOME", result: { ...result, verified: false }
  }), null);
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_1X2_3WAY", settlementRule: "SOCCER_1X2_3WAY",
    outcomeCode: "HOME", result: { status: "cancelled", isFinal: true, verified: true }
  }), "VOID");
});

test("Asian Handicap quarter lines produce half-win and half-loss", () => {
  const draw = { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true };
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
    settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY",
    outcomeCode: "HOME_HANDICAP", lineValue: "-0.25", result: draw
  }), "HALF_LOST");
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
    settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY",
    outcomeCode: "AWAY_HANDICAP", lineValue: "0.25", result: draw
  }), "HALF_WON");
  assert.throws(() => evaluateSoccerMarketLeg({
    marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
    settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY",
    outcomeCode: "HOME_HANDICAP", lineValue: "0.10", result: draw
  }), /SPORTSBOOK_SETTLEMENT_LINE_INVALID/);
});

test("Soccer totals quarter lines produce half-win and half-loss", () => {
  const twoGoals = { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true };
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_TOTALS_2WAY", settlementRule: "SOCCER_TOTALS_2WAY",
    outcomeCode: "OVER", lineValue: "2.25", result: twoGoals
  }), "HALF_LOST");
  assert.equal(evaluateSoccerMarketLeg({
    marketCode: "SOCCER_TOTALS_2WAY", settlementRule: "SOCCER_TOTALS_2WAY",
    outcomeCode: "UNDER", lineValue: "2.25", result: twoGoals
  }), "HALF_WON");
});

test("fixed-point single and parlay payouts calculate half outcomes without floating point", () => {
  assert.equal(calculateTicketPayout(10_000, [
    { acceptedOdds: "2.000000", resultStatus: "HALF_WON" }
  ]), 15_000);
  assert.equal(calculateTicketPayout(10_000, [
    { acceptedOdds: "2.000000", resultStatus: "HALF_LOST" }
  ]), 5_000);
  assert.equal(calculateTicketPayout(10_000, [
    { acceptedOdds: "2.000000", resultStatus: "HALF_LOST" },
    { acceptedOdds: "2.000000", resultStatus: "WON" }
  ]), 10_000);
});

test("parlay settlement classifies final return as win, loss, push or void", () => {
  assert.equal(evaluateTicketStatus(["WON", "WON"], { stake: 10_000, payout: 30_000 }), "WON");
  assert.equal(evaluateTicketStatus(["WON", "LOST"], { stake: 10_000, payout: 0 }), "LOST");
  assert.equal(evaluateTicketStatus(["HALF_LOST", "WON"], { stake: 10_000, payout: 10_000 }), "PUSH");
  assert.equal(evaluateTicketStatus(["VOID", "VOID"], { stake: 10_000, payout: 10_000 }), "VOID");
  assert.equal(evaluateTicketStatus(["WON", "PENDING"], { stake: 10_000, payout: 20_000 }), null);
});


