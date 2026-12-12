import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSoccerResultSnapshot,
  hasSettledSoccerResultChanged,
  calculateSportsbookSettlementPayout,
  evaluateSportsbookTicketResults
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
  provider_payload: { soccer_v4: { score_period: "NORMAL_TIME" } },
  ...overrides
});

test("settled result comparison detects changed provider scores without an operator acknowledgement baseline", () => {
  const source = result({
    provider_payload: {
      sport_event_status: {
        status: "closed", match_status: "ended",
        home_normaltime_score: 2, away_normaltime_score: 1
      },
      soccer_v4: {
        score_period: "NORMAL_TIME",
        total_home_score: 3, total_away_score: 1,
        validation_required: false
      }
    }
  });
  const baseline = buildSoccerResultSnapshot(source);
  const sameResultLater = buildSoccerResultSnapshot({
    ...source,
    received_at: new Date("2026-11-27T13:00:00Z")
  });
  assert.equal(hasSettledSoccerResultChanged(baseline, sameResultLater), false);

  const corrected = buildSoccerResultSnapshot({
    ...source,
    home_score: 1,
    provider_payload: {
      ...source.provider_payload,
      sport_event_status: {
        ...source.provider_payload.sport_event_status,
        home_normaltime_score: 1
      }
    }
  });
  assert.equal(hasSettledSoccerResultChanged(baseline, corrected), true);
  assert.equal(baseline.scorePeriod, "NORMAL_TIME");
});

test("only confirmed Soccer closed results grade a mapped 1X2 leg", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result()]);
  assert.equal(evaluation.ready, true);
  assert.deepEqual(evaluation.legStatuses, [{ legId: "leg-1", resultStatus: "WON" }]);
  assert.equal(evaluation.ticketStatus, undefined);
  assert.equal(evaluation.resultPayloads[0].providerGeneratedAt, null);
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.100000", resultStatus: "WON" }
  ]), 21_000);
});

test("non-Sportradar or provider-unverified results remain on automatic retry", () => {
  for (const patch of [
    { result_source: "manual" },
    { provider_payload: { soccer_v4: { score_period: "NORMAL_TIME", validation_required: true } } },
    { provider_payload: { soccer_v4: { score_period: "NORMAL_TIME", decided_by_fed: true } } },
    { provider_payload: { soccer_v4: { score_period: "NORMAL_TIME", scout_abandoned: true } } }
  ]) {
    const evaluation = evaluateSportsbookTicketResults([leg()], [result(patch)]);
    assert.equal(evaluation.ready, false);

  }
});

test("results without an explicit normal-time score marker remain on automatic retry", () => {
  const evaluation = evaluateSportsbookTicketResults([leg()], [result({
    provider_payload: { soccer_v4: { score_period: "TOTAL_MATCH" } }
  })]);
  assert.equal(evaluation.ready, false);

  assert.equal(evaluation.reason, "RESULT_SCORE_PERIOD_UNVERIFIED");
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
  assert.deepEqual(evaluation.legStatuses, [{ legId: "leg-1", resultStatus: "VOID" }]);
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.10", resultStatus: "VOID" }
  ]), 10_000);
});

test("abandoned and postponed events require owner review and are never auto-refunded", () => {
  for (const status of ["abandoned", "postponed"]) {
    const evaluation = evaluateSportsbookTicketResults([leg()], [result({
      event_status: status, home_score: null, away_score: null
    })]);
    assert.equal(evaluation.ready, false, status);
    assert.equal(evaluation.manualReview, true, status);
    assert.equal(evaluation.reason, status === "abandoned" ? "PROVIDER_EVENT_ABANDONED" : "PROVIDER_EVENT_POSTPONED", status);
    assert.deepEqual(evaluation.legStatuses, [], status);
  }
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

test("unmapped settlement contract stays pending instead of being graded as a loss", () => {
  const evaluation = evaluateSportsbookTicketResults(
    [leg({ market_code: "UNKNOWN", settlement_rule: "UNKNOWN" })], [result()]
  );
  assert.equal(evaluation.ready, false);

  assert.equal(evaluation.reason, "SETTLEMENT_MAPPING_UNSUPPORTED");
});

test("fixed-point parlay payout excludes void legs and truncates fractional IDR", () => {
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.100000", resultStatus: "WON" },
    { accepted_odds: "1.500000", resultStatus: "VOID" },
    { accepted_odds: "1.800000", resultStatus: "WON" }
  ]), 37_800);
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.10", resultStatus: "LOST" }
  ]), 0);
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.00", resultStatus: "HALF_WON" }
  ]), 15_000);
  assert.equal(calculateSportsbookSettlementPayout(10_000, [
    { accepted_odds: "2.00", resultStatus: "HALF_LOST" },
    { accepted_odds: "2.00", resultStatus: "WON" }
  ]), 10_000);
});


test("Asian Handicap and Totals results use the exact line saved on each ticket leg", () => {
  const draw = result({
    home_score: 1, away_score: 1,
    provider_payload: {
      sport_event_status: {
        status: "closed", home_normaltime_score: 1, away_normaltime_score: 1
      },
      soccer_v4: { score_period: "NORMAL_TIME" }
    }
  });
  const ah = evaluateSportsbookTicketResults([
    leg({
      market_code: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlement_rule: "SOCCER_ASIAN_HANDICAP_2WAY",
      outcome_code: "HOME_HANDICAP",
      line_value: "-0.25",
      period_code: "FT"
    })
  ], [draw]);
  assert.equal(ah.ready, true);
  assert.equal(ah.legStatuses[0].resultStatus, "HALF_LOST");
  assert.equal(ah.resultPayloads[0].lineValue, "-0.25");

  const total = evaluateSportsbookTicketResults([
    leg({
      market_code: "SOCCER_TOTALS_2WAY",
      settlement_rule: "SOCCER_TOTALS_2WAY",
      outcome_code: "UNDER",
      line_value: "2.25",
      period_code: "FT"
    })
  ], [draw]);
  assert.equal(total.ready, true);
  assert.equal(total.legStatuses[0].resultStatus, "HALF_WON");
  assert.equal(total.resultPayloads[0].lineValue, "2.25");
});


test("HT settlement uses regular period 1 rather than the final score", () => {
  const source = result({
    home_score: 1, away_score: 2,
    provider_payload: {
      sport_event_status: {
        status: "closed", match_status: "ended",
        home_normaltime_score: 1, away_normaltime_score: 2,
        period_scores: [
          { type: "regular_period", number: 1, home_score: 1, away_score: 0 },
          { type: "regular_period", number: 2, home_score: 0, away_score: 2 }
        ]
      },
      soccer_v4: { score_period: "NORMAL_TIME", validation_required: false }
    }
  });
  const ht = evaluateSportsbookTicketResults([leg({ period_code: "HT", outcome_code: "HOME" })], [source]);
  assert.equal(ht.ready, true);
  assert.equal(ht.legStatuses[0].resultStatus, "WON");
  assert.equal(ht.resultPayloads[0].periodCode, "HT");
  assert.equal(ht.resultPayloads[0].halftimeHomeScore, 1);
  assert.equal(ht.resultPayloads[0].settlementHomeScore, 1);

  const ft = evaluateSportsbookTicketResults([leg({ period_code: "FT", outcome_code: "HOME" })], [source]);
  assert.equal(ft.ready, true);
  assert.equal(ft.legStatuses[0].resultStatus, "LOST");
});

test("HT Asian Handicap and Totals settle against the first-period score and saved line", () => {
  const source = result({
    home_score: 1, away_score: 2,
    provider_payload: {
      sport_event_status: {
        status: "closed", match_status: "ended",
        home_normaltime_score: 1, away_normaltime_score: 2,
        period_scores: [
          { type: "regular_period", number: 1, home_score: 1, away_score: 0 },
          { type: "regular_period", number: 2, home_score: 0, away_score: 2 }
        ]
      },
      soccer_v4: { score_period: "NORMAL_TIME", validation_required: false }
    }
  });
  const handicap = evaluateSportsbookTicketResults([
    leg({
      period_code: "HT",
      market_code: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlement_rule: "SOCCER_ASIAN_HANDICAP_2WAY",
      outcome_code: "HOME_HANDICAP",
      line_value: "-0.25"
    })
  ], [source]);
  assert.equal(handicap.ready, true);
  assert.equal(handicap.legStatuses[0].resultStatus, "WON");
  assert.equal(handicap.resultPayloads[0].settlementHomeScore, 1);
  assert.equal(handicap.resultPayloads[0].settlementAwayScore, 0);
  assert.equal(handicap.resultPayloads[0].periodCode, "HT");

  const totals = evaluateSportsbookTicketResults([
    leg({
      period_code: "HT",
      market_code: "SOCCER_TOTALS_2WAY",
      settlement_rule: "SOCCER_TOTALS_2WAY",
      outcome_code: "OVER",
      line_value: "0.5"
    })
  ], [source]);
  assert.equal(totals.ready, true);
  assert.equal(totals.legStatuses[0].resultStatus, "WON");
  assert.equal(totals.resultPayloads[0].settlementHomeScore, 1);
  assert.equal(totals.resultPayloads[0].settlementAwayScore, 0);
});

test("HT settlement refuses missing, duplicate or malformed first-period scores", () => {
  const invalidPayloads = [
    { period_scores: [] },
    { period_scores: [{ type: "regular_period", number: 2, home_score: 1, away_score: 0 }] },
    { period_scores: [
      { type: "regular_period", number: 1, home_score: 1, away_score: 0 },
      { type: "regular_period", number: 1, home_score: 2, away_score: 0 }
    ] },
    { period_scores: [{ type: "regular_period", number: 1, home_score: -1, away_score: 0 }] }
  ];
  for (const statusPatch of invalidPayloads) {
    const evaluation = evaluateSportsbookTicketResults([leg({ period_code: "HT" })], [
      result({ provider_payload: {
        sport_event_status: { status: "closed", home_normaltime_score: 2, away_normaltime_score: 0, ...statusPatch },
        soccer_v4: { score_period: "NORMAL_TIME" }
      } })
    ]);
    assert.equal(evaluation.ready, false);

    assert.equal(evaluation.reason, "HALF_TIME_SCORE_UNAVAILABLE");
  }
});

test("provider result correction detection includes the HT score", () => {
  const payload = {
    sport_event_status: {
      status: "closed", home_normaltime_score: 2, away_normaltime_score: 1,
      period_scores: [{ type: "regular_period", number: 1, home_score: 1, away_score: 0 }]
    },
    soccer_v4: { score_period: "NORMAL_TIME" }
  };
  const baseline = buildSoccerResultSnapshot(result({ period_code: "HT", provider_payload: payload }));
  const corrected = buildSoccerResultSnapshot(result({
    period_code: "HT",
    provider_payload: {
      ...payload,
      sport_event_status: {
        ...payload.sport_event_status,
        period_scores: [{ type: "regular_period", number: 1, home_score: 0, away_score: 0 }]
      }
    }
  }));
  assert.equal(hasSettledSoccerResultChanged(baseline, corrected), true);
});



test("an FT-only correction does not flag an HT ticket when its halftime score is unchanged", () => {
  const baselinePayload = {
    sport_event_status: {
      status: "closed", home_normaltime_score: 2, away_normaltime_score: 1,
      period_scores: [{ type: "regular_period", number: 1, home_score: 1, away_score: 0 }]
    },
    soccer_v4: { score_period: "NORMAL_TIME" }
  };
  const baseline = buildSoccerResultSnapshot(result({
    period_code: "HT", home_score: 2, away_score: 1, provider_payload: baselinePayload
  }));
  const ftCorrected = buildSoccerResultSnapshot(result({
    period_code: "HT", home_score: 3, away_score: 1,
    provider_payload: {
      ...baselinePayload,
      sport_event_status: {
        ...baselinePayload.sport_event_status,
        home_normaltime_score: 3
      }
    }
  }));
  assert.equal(hasSettledSoccerResultChanged(baseline, ftCorrected), false);
});

test("adding HT correction tracking does not reopen unchanged historical FT settlements", () => {
  const previouslySettledFt = {
    resultSource: "sportradar-soccer-v4",
    eventStatus: "closed",
    homeScore: 2,
    awayScore: 1,
    homeNormaltimeScore: 2,
    awayNormaltimeScore: 1,
    scorePeriod: "NORMAL_TIME",
    verified: true,
    validationRequired: false
  };
  const currentFt = buildSoccerResultSnapshot(result({
    period_code: "FT",
    provider_payload: {
      sport_event_status: {
        status: "closed",
        home_normaltime_score: 2,
        away_normaltime_score: 1,
        period_scores: [{ type: "regular_period", number: 1, home_score: 1, away_score: 0 }]
      },
      soccer_v4: { score_period: "NORMAL_TIME" }
    }
  }));
  assert.equal(hasSettledSoccerResultChanged(previouslySettledFt, previouslySettledFt, currentFt), false);
});

test("unsupported mappings and invalid settlement lines stay pending for automatic retry", () => {
  const invalidLine = evaluateSportsbookTicketResults([
    leg({
      market_code: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlement_rule: "SOCCER_ASIAN_HANDICAP_2WAY",
      outcome_code: "HOME_HANDICAP",
      line_value: "0.10"
    })
  ], [result()]);
  assert.equal(invalidLine.ready, false);

  assert.equal(invalidLine.reason, "SETTLEMENT_LINE_INVALID");
});

test("settlement payout rejects invalid stored ticket values", () => {
  assert.throws(() => calculateSportsbookSettlementPayout(0, "WON", [
    { accepted_odds: "2.10", resultStatus: "WON" }
  ]), error => error.code === "SPORTSBOOK_SETTLEMENT_PAYOUT_INVALID");
});
