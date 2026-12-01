import test from "node:test";
import assert from "node:assert/strict";
import {
  areSettlementResultsFresh,
  calculateSportsbookSettlementPayout,
  evaluateSportsbookTicketResults,
  hasResultChangedSinceBaseline,
  resolveSoccerSettlementScore
} from "../src/sportsbook-next/settlement-service.js";

const leg = overrides => ({
  id: "leg-1",
  provider_event_id: "sr:sport_event:1001",
  market_code: "SOCCER_1X2_3WAY",
  outcome_code: "HOME",
  settlement_rule: "SOCCER_1X2_3WAY",
  accepted_odds: "2.100000",
  ...overrides
});

const result = overrides => ({
  provider_event_id: "sr:sport_event:1001",
  result_source: "sportradar-soccer-v4",
  event_status: "closed",
  home_score: 2,
  away_score: 1,
  source_updated_at: null,
  received_at: new Date("2026-11-27T12:00:00Z"),
  verified: true,
  provider_payload: { sport_event_status: { status: "closed", match_status: "ended" } },
  ...overrides
});

test("settlement requires complete, recent local result receipts and a configured age limit", () => {
  const now = Date.parse("2026-12-01T09:00:00.000Z");
  const recent = [{ received_at: new Date("2026-12-01T08:59:00.000Z") }];
  assert.equal(areSettlementResultsFresh(recent, now, 3600), true);
  assert.equal(areSettlementResultsFresh([{ received_at: new Date("2026-12-01T08:00:00.000Z") }], now, 3600), true);
  assert.equal(areSettlementResultsFresh([{ received_at: new Date("2026-12-01T07:59:59.999Z") }], now, 3600), false);
  assert.equal(areSettlementResultsFresh([{ received_at: new Date("2026-12-01T09:00:01.000Z") }], now, 3600), false);
  assert.equal(areSettlementResultsFresh([{ received_at: null }], now, 3600), false);
  assert.equal(areSettlementResultsFresh([], now, 3600), false);
  assert.equal(areSettlementResultsFresh(recent, now, null), false);
  assert.equal(areSettlementResultsFresh(recent, now, 0), false);
});

test("only confirmed Soccer closed results settle a mapped 1X2 leg", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result()]);
  assert.equal(evaluation.ready, true);
  assert.equal(evaluation.ticketStatus, "WON");
  assert.deepEqual(evaluation.legStatuses, [{ legId: "leg-1", resultStatus: "WON" }]);
  assert.equal(evaluation.resultPayloads[0].providerGeneratedAt, null);
});

test("ended is not final and cannot settle a ticket", () => {
  const evaluation = evaluateSportsbookTicketResults(
    [leg()], [result({ event_status: "ended" })]
  );
  assert.equal(evaluation.ready, false);
  assert.equal(evaluation.reason, "RESULT_NOT_FINAL");
});

test("cancelled is a provider-confirmed VOID even without scores", () => {
  const evaluation = evaluateSportsbookTicketResults(
    [leg()], [result({ event_status: "cancelled", home_score: null, away_score: null })]
  );
  assert.equal(evaluation.ready, true);
  assert.equal(evaluation.ticketStatus, "VOID");
  assert.deepEqual(evaluation.legStatuses, [{ legId: "leg-1", resultStatus: "VOID" }]);
  assert.equal(calculateSportsbookSettlementPayout(10_000, "VOID", [
    { accepted_odds: "2.10", resultStatus: "VOID" }
  ]), 10_000);
});

test("unverified, missing, suspended or ended results remain unsettled", () => {
  for (const rows of [
    [],
    [result({ verified: false })],
    [result({ event_status: "suspended" })]
  ]) {
    const evaluation = evaluateSportsbookTicketResults([leg()], rows);
    assert.equal(evaluation.ready, false);
  }
});

test("score resolver never falls back to total score for closed result without match_status", () => {
  const score = resolveSoccerSettlementScore(result({
    home_score: 3,
    away_score: 2,
    provider_payload: { sport_event_status: { status: "closed" } }
  }));
  assert.equal(score.ready, false);
  assert.equal(score.manualReview, true);
  assert.equal(score.reason, "MATCH_STATUS_MISSING");
});

test("closed result without match_status or normal-time scores requires manual review", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result({
    provider_payload: { sport_event_status: { status: "closed" } },
    verified: false
  })]);
  assert.equal(evaluation.ready, false);
  assert.equal(evaluation.manualReview, true);
  assert.equal(evaluation.reason, "MATCH_STATUS_MISSING");
});

test("closed result without match_status can use complete normal-time scores", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result({
    provider_payload: {
      sport_event_status: {
        status: "closed", home_normaltime_score: 2, away_normaltime_score: 1
      }
    }
  })]);
  assert.equal(evaluation.ready, true);
  assert.equal(evaluation.resultPayloads[0].scoreBasis, "NORMAL_TIME");
});

test("unmapped settlement contract is quarantined instead of graded as a loss", () => {
  const evaluation = evaluateSportsbookTicketResults(
    [leg({ market_code: "UNKNOWN", settlement_rule: "UNKNOWN" })], [result()]
  );
  assert.equal(evaluation.ready, false);
  assert.equal(evaluation.manualReview, true);
  assert.equal(evaluation.reason, "SETTLEMENT_MAPPING_UNSUPPORTED");
});

test("fixed-point parlay payout excludes void legs and truncates fractional IDR", () => {
  assert.equal(calculateSportsbookSettlementPayout(10_000, "WON", [
    { accepted_odds: "2.100000", resultStatus: "WON" },
    { accepted_odds: "1.500000", resultStatus: "VOID" },
    { accepted_odds: "1.800000", resultStatus: "WON" }
  ]), 37_800);
  assert.equal(calculateSportsbookSettlementPayout(10_000, "LOST", [
    { accepted_odds: "2.10", resultStatus: "LOST" }
  ]), 0);
});

test("settlement payout rejects invalid stored ticket values", () => {
  assert.throws(() => calculateSportsbookSettlementPayout(0, "WON", [
    { accepted_odds: "2.10", resultStatus: "WON" }
  ]), error => error.code === "SPORTSBOOK_SETTLEMENT_PAYOUT_INVALID");
});


test("full-time 1X2 grades normal-time score when match continues to penalties", () => {
  const providerResult = result({
    home_score: 2,
    away_score: 1,
    provider_payload: {
      sport_event_status: {
        status: "closed",
        match_status: "ap",
        home_normaltime_score: 1,
        away_normaltime_score: 1
      }
    }
  });
  const drawEvaluation = evaluateSportsbookTicketResults(
    [leg({ outcome_code: "DRAW" })], [providerResult]
  );
  const homeEvaluation = evaluateSportsbookTicketResults(
    [leg({ outcome_code: "HOME" })], [providerResult]
  );
  assert.equal(drawEvaluation.ready, true);
  assert.equal(drawEvaluation.ticketStatus, "WON");
  assert.equal(drawEvaluation.resultPayloads[0].scoreBasis, "NORMAL_TIME");
  assert.equal(drawEvaluation.resultPayloads[0].settlementHomeScore, 1);
  assert.equal(homeEvaluation.ticketStatus, "LOST");
});

test("extra-time or penalties without confirmed normal-time scores are sent to manual review", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result({
    provider_payload: {
      sport_event_status: { status: "closed", match_status: "aet" }
    }
  })]);
  assert.equal(evaluation.ready, false);
  assert.equal(evaluation.manualReview, true);
  assert.equal(evaluation.reason, "REGULATION_SCORE_UNAVAILABLE");
});

test("reviewed result baseline suppresses identical repeat polls but detects a later score correction", () => {
  const settled = {
    providerEventId: "sr:sport_event:1001",
    resultSource: "sportradar-soccer-v4",
    eventStatus: "closed",
    homeScore: 2,
    awayScore: 1,
    homeNormaltimeScore: 1,
    awayNormaltimeScore: 1,
    matchStatus: "ap",
    verified: true
  };
  const reviewed = { ...settled, receivedAt: "2026-11-28T10:00:00Z" };
  const repeatedPoll = { ...reviewed, receivedAt: "2026-11-28T11:00:00Z" };
  const corrected = { ...repeatedPoll, homeNormaltimeScore: 2 };
  assert.equal(hasResultChangedSinceBaseline(settled, reviewed, repeatedPoll), false);
  assert.equal(hasResultChangedSinceBaseline(settled, reviewed, corrected), true);
});


test("Soccer 1X2 grades all three outcomes strictly from the confirmed result", () => {
  const scenarios = [
    { home: 2, away: 0, expected: { HOME: "WON", DRAW: "LOST", AWAY: "LOST" } },
    { home: 1, away: 1, expected: { HOME: "LOST", DRAW: "WON", AWAY: "LOST" } },
    { home: 0, away: 2, expected: { HOME: "LOST", DRAW: "LOST", AWAY: "WON" } }
  ];
  for (const scenario of scenarios) {
    for (const [selection, expectedStatus] of Object.entries(scenario.expected)) {
      const evaluation = evaluateSportsbookTicketResults(
        [leg({ outcome_code: selection })],
        [result({ home_score: scenario.home, away_score: scenario.away })]
      );
      assert.equal(evaluation.ready, true);
      assert.equal(evaluation.legStatuses[0].resultStatus, expectedStatus);
    }
  }
});
