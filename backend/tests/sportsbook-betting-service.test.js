import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateSportsbookBetAmounts,
  decimalOddsToMicros,
  normalizeSportsbookLegInput,
  getSportsbookBetAcceptanceReadiness,
  combineSportsbookReadinessWithFeed,
  calculateSoccerResultQuotaRequirement,
  calculateRequiredSportsbookRiskReserve,
  getSportsbookBetLimits,
  getSportsbookTicketLimits,
  toMemberSportsbookReadiness,
  assertNoPendingSportsbookEventReview,
  __sportsbookBetting,
  verifyProviderBetPrice
} from "../src/sportsbook-next/betting-service.js";

const getReadiness = options => getSportsbookBetAcceptanceReadiness({
  loadResultPollingDemand: async () => ({ openDateCount: 0, correctionDateCount: 0 }),
  loadRegularV1MappingCount: async () => 0,
  loadPendingResultCorrectionCount: async () => 0,
  ...options
});

const readyEnv = {
  SPORTSBOOK_BET_ACCEPTANCE_ENABLED: "true",
  SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED: "true",
  SPORTSBOOK_SETTLEMENT_ENABLED: "true",
  SPORTRADAR_ODDS_ENABLED: "true",
  SPORTRADAR_API_KEY: "test-key-not-used",
  SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "120",
  SPORTRADAR_ACCESS_LEVEL: "trial",
  SPORTRADAR_SOCCER_ENABLED: "true",
  SPORTRADAR_SOCCER_ACCESS_LEVEL: "trial",
  SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true",
  SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
  SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
  SPORTRADAR_SOCCER_POLL_MINUTES: "60",
  SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
  SPORTRADAR_QUOTA_BASELINE_CONFIRMED: "true",
  SPORTRADAR_MAX_CALLS_PER_30_DAYS: "800",
  SPORTSBOOK_POLL_MINUTES: "150",
  SPORTRADAR_DAYS_AHEAD: "0",
  SPORTRADAR_SPORT_IDS: "sr:sport:1",
  SPORTRADAR_INITIAL_30_DAY_USAGE: "0",
  SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS: "300",
  SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR: "10000",
  SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR: "10000000",
  SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR: "100000000",
  SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR: "10000",
  SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR: "2000000",
  SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR: "500000000"
};

function healthyRedis(now, {
  refreshPending = false, lastSuccessAgeMs = 15_000,
  soccerPaginationComplete = true, soccerRemaining = null,
  workerRemaining = null, betRevalidationRemaining = null,
  monthlyUsed = null, maxCalls = 800, betLimit = 120,
  malformedQuotaUsage = false, settlementSummary = {}, regularV1Status = null
} = {}) {
  const completeSettlementSummary = {
    liquidityBlocked: 0,
    ...settlementSummary
  };
  const values = new Map([
    [__sportsbookBetting.FEED_STATUS_KEY, JSON.stringify({
      complete: true, quotaLimited: false, errorCount: 0,
      reconcilePending: 0, changedPending: 0
    })],
    [__sportsbookBetting.SNAPSHOT_KEY, JSON.stringify({ complete: true, refreshPending })],
    [__sportsbookBetting.SOCCER_STATUS_KEY, JSON.stringify({ cycleComplete: true, dateComplete: true, pagination: { complete: soccerPaginationComplete } })],
    [__sportsbookBetting.SOCCER_HEARTBEAT_KEY, new Date(now - 15_000).toISOString()],
    [__sportsbookBetting.SETTLEMENT_STATUS_KEY, JSON.stringify({ healthy: true, summary: completeSettlementSummary })],
    [__sportsbookBetting.SETTLEMENT_HEARTBEAT_KEY, new Date(now - 15_000).toISOString()],
    ...(regularV1Status ? [["sportsbook:regular-v1:status:v1", JSON.stringify(regularV1Status)]] : [])
  ]);
  return {
    get: async key => values.get(key) ?? null,
    eval: async (_script, options) => {
      const args = options?.arguments || [];
      if (options?.keys?.length === 2) {
        if (malformedQuotaUsage) return null;
        const soccerBaseline = Number(args[2] || 0);
        return [soccerRemaining === null ? soccerBaseline : Math.max(soccerBaseline, 800 - soccerRemaining)];
      }
      if (malformedQuotaUsage) return null;
      const baseline = Number(args[2] || 0);
      const workerLimit = maxCalls - betLimit;
      const workerUsed = workerRemaining === null
        ? baseline
        : Math.max(baseline, workerLimit - workerRemaining);
      const betUsed = betRevalidationRemaining === null
        ? 0
        : Math.max(0, betLimit - betRevalidationRemaining);
      const used = monthlyUsed ?? workerUsed + betUsed;
      return [0, used, workerUsed, betUsed];
    }
  };
}

test("provider revalidation accepts only the exact active event, market, bookmaker, outcome and unchanged odds", () => {
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const leg = {
    providerEventId: "sr:sport_event:123",
    providerMarketKey: "sr:market:1|1x2",
    providerBookId: "sr:book:10",
    providerSelectionKey: "sr:outcome:1|",
    expectedOddsMicros: 2_100_000n
  };
  const stored = {
    scheduled_at: new Date("2026-11-28T11:00:00.000Z"),
    provider_market_id: "sr:market:1",
    outcome_type: "home",
    market_payload: { specifiers: "" },
    odds_decimal: "2.100"
  };
  const payload = {
    generated_at: "2026-11-28T09:59:59.000Z",
    sport_event: {
      id: leg.providerEventId,
      start_time: "2026-11-28T11:00:00+00:00",
      start_time_confirmed: true,
      status: "not_started",
      competitors: []
    },
    markets: [{
      id: "sr:market:1", name: "1x2", is_live: false,
      books: [{
        id: "sr:book:10", name: "Test Book", removed: false,
        outcomes: [{ id: "sr:outcome:1", type: "home", odds_decimal: "2.10", removed: false }]
      }]
    }]
  };
  const result = verifyProviderBetPrice(payload, leg, stored, now);
  assert.equal(result.odds, "2.1");
  assert.equal(result.providerGeneratedAt, "2026-11-28T09:59:59.000Z");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, markets: [{ ...payload.markets[0], books: [{ ...payload.markets[0].books[0], outcomes: [{ ...payload.markets[0].books[0].outcomes[0], odds_decimal: "2.20" }] }] }]
  }, leg, stored, now), error => error.code === "SPORTSBOOK_PRICE_CHANGED");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, markets: [{ ...payload.markets[0], books: [{ ...payload.markets[0].books[0], outcomes: [{ ...payload.markets[0].books[0].outcomes[0], removed: true }] }] }]
  }, leg, stored, now), error => error.code === "SPORTSBOOK_PROVIDER_OUTCOME_REMOVED");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, sport_event: { ...payload.sport_event, start_time_confirmed: false }
  }, leg, stored, now), error => error.code === "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, sport_event: { ...payload.sport_event, status: "ended" }
  }, leg, stored, now), error => error.code === "SPORTSBOOK_EVENT_NOT_PREMATCH");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, generated_at: "2026-11-28T09:50:00.000Z"
  }, leg, stored, now), error => error.code === "SPORTSBOOK_PROVIDER_DATA_STALE");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, generated_at: "2026-11-28T10:02:00.000Z"
  }, leg, stored, now), error => error.code === "SPORTSBOOK_PROVIDER_DATA_STALE");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, sport_event: { ...payload.sport_event, replaced_by: "sr:sport_event:456" }
  }, leg, stored, now), error => error.code === "SPORTSBOOK_EVENT_REPLACED");
  assert.throws(() => verifyProviderBetPrice({
    ...payload, markets: [{ ...payload.markets[0], is_live: true }]
  }, leg, stored, now), error => error.code === "SPORTSBOOK_PROVIDER_MARKET_CLOSED");
});

test("provider revalidation locks the exact Asian Handicap line, not only event and odds", () => {
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const leg = {
    providerEventId: "sr:sport_event:321",
    providerMarketKey: "sr:market:16|handicap",
    providerBookId: "sr:book:10",
    providerSelectionKey: "sr:outcome:ah-home|-0.25",
    expectedOddsMicros: 2_000_000n
  };
  const stored = {
    scheduled_at: new Date("2026-11-28T11:00:00.000Z"),
    provider_market_id: "sr:market:16",
    outcome_type: "home",
    market_payload: { specifiers: "" },
    odds_decimal: "2.00",
    line_value: "-0.25"
  };
  const payload = {
    generated_at: "2026-11-28T09:59:59.000Z",
    sport_event: {
      id: leg.providerEventId, start_time: "2026-11-28T11:00:00Z",
      start_time_confirmed: true, status: "not_started", competitors: []
    },
    markets: [{
      id: "sr:market:16", name: "handicap", is_live: false,
      books: [{
        id: "sr:book:10", name: "Test Book",
        outcomes: [{
          id: "sr:outcome:ah-home", type: "home", handicap: "-0.25",
          odds_decimal: "2.00", removed: false
        }]
      }]
    }]
  };
  const verified = verifyProviderBetPrice(payload, leg, stored, now);
  assert.equal(verified.lineValue, "-0.25");
  const changedLine = {
    ...payload,
    markets: [{
      ...payload.markets[0],
      books: [{
        ...payload.markets[0].books[0],
        outcomes: [{
          ...payload.markets[0].books[0].outcomes[0],
          handicap: "-0.5"
        }]
      }]
    }]
  };
  assert.throws(() => verifyProviderBetPrice(changedLine, {
    ...leg, providerSelectionKey: "sr:outcome:ah-home|-0.5"
  }, stored, now), error => error.code === "SPORTSBOOK_SETTLEMENT_LINE_CHANGED");
});

test("client bet selections must use canonical Sportradar sport-event URNs", () => {
  const leg = normalizeSportsbookLegInput({
    providerEventId: "sr:sport_event:123456",
    providerMarketKey: "sr:market:1|1x2",
    providerBookId: "sr:book:1",
    providerSelectionKey: "sr:outcome:home|",
    expectedOdds: "2.10"
  });
  assert.equal(leg.providerEventId, "sr:sport_event:123456");
  assert.equal(leg.expectedOddsMicros, 2_100_000n);
  for (const providerEventId of ["sr:match:123456", "sr:sport_event:abc", "sr:sport_event:\\123"]) {
    assert.throws(() => normalizeSportsbookLegInput({
      providerEventId, providerMarketKey: "m", providerBookId: "b",
      providerSelectionKey: "s", expectedOdds: "2.10"
    }), error => error.code === "SPORTSBOOK_EVENT_ID_INVALID");
  }
});

test("decimal odds are parsed to exact six-decimal integer precision", () => {
  assert.equal(decimalOddsToMicros("2.10"), 2_100_000n);
  assert.equal(decimalOddsToMicros("12.345678"), 12_345_678n);
  assert.throws(() => decimalOddsToMicros("1.00"), error => error.code === "SPORTSBOOK_ODDS_OUT_OF_RANGE");
  assert.throws(() => decimalOddsToMicros("2e0"), error => error.code === "SPORTSBOOK_ODDS_INVALID");
  assert.throws(() => decimalOddsToMicros("2.1234567"), error => error.code === "SPORTSBOOK_ODDS_INVALID");
});

test("parlay odds and payout use fixed-point integer arithmetic", () => {
  assert.deepEqual(
    calculateSportsbookBetAmounts(10_000, ["2.10", "1.80"], 50_000),
    { totalOdds: "3.780000", potentialPayout: 37_800, oddsMicros: ["2100000", "1800000"] }
  );
  assert.equal(calculateSportsbookBetAmounts(1_000, ["1.91", "1.91"], 10_000).potentialPayout, 3_648);
});

test("single and mix parlay use distinct configured stake and payout limits", () => {
  const single = getSportsbookTicketLimits(readyEnv, 1);
  const parlay = getSportsbookTicketLimits(readyEnv, 2);
  assert.deepEqual(
    { min: single.minStakeIdr, maxStake: single.maxStakeIdr, maxPayout: single.maxPayoutIdr },
    { min: 10_000, maxStake: 10_000_000, maxPayout: 100_000_000 }
  );
  assert.deepEqual(
    { min: parlay.minStakeIdr, maxStake: parlay.maxStakeIdr, maxPayout: parlay.maxPayoutIdr },
    { min: 10_000, maxStake: 2_000_000, maxPayout: 500_000_000 }
  );
  assert.equal(__sportsbookBetting.validateStakeBounds(10_000, single.minStakeIdr, single.maxStakeIdr, "tunggal"), true);
  assert.equal(__sportsbookBetting.validateStakeBounds(2_000_000, parlay.minStakeIdr, parlay.maxStakeIdr, "mix parlay"), true);
  assert.throws(() => __sportsbookBetting.validateStakeBounds(9_999, single.minStakeIdr, single.maxStakeIdr, "tunggal"),
    error => error.code === "SPORTSBOOK_STAKE_BELOW_MINIMUM" && /tunggal/.test(error.message));
  assert.throws(() => __sportsbookBetting.validateStakeBounds(10_000_001, single.minStakeIdr, single.maxStakeIdr, "tunggal"),
    error => error.code === "SPORTSBOOK_STAKE_LIMIT" && /10\.000\.000/.test(error.message));
  assert.throws(() => __sportsbookBetting.validateStakeBounds(2_000_001, parlay.minStakeIdr, parlay.maxStakeIdr, "mix parlay"),
    error => error.code === "SPORTSBOOK_STAKE_LIMIT" && /mix parlay/.test(error.message));
  assert.throws(() => getSportsbookTicketLimits(readyEnv, 0), error => error.code === "SPORTSBOOK_LEGS_INVALID");
});

test("risk reserve requirement uses the largest profit exposure across single and mix parlay", () => {
  const limits = getSportsbookBetLimits(readyEnv);
  assert.equal(calculateRequiredSportsbookRiskReserve(limits), 499_990_000);
  assert.equal(calculateRequiredSportsbookRiskReserve({
    single: { ...limits.single, configured: true },
    parlay: { ...limits.parlay, maxPayoutIdr: 500_000_000, configured: true }
  }), 499_990_000);
  assert.equal(calculateRequiredSportsbookRiskReserve({
    ...limits, parlay: { ...limits.parlay, configured: false }
  }), null);
});

test("single and mix parlay payout ceilings are independently enforced", () => {
  const single = getSportsbookTicketLimits(readyEnv, 1);
  const parlay = getSportsbookTicketLimits(readyEnv, 3);
  assert.equal(
    calculateSportsbookBetAmounts(100_000, ["1000"], single.maxPayoutIdr).potentialPayout,
    100_000_000
  );
  assert.throws(
    () => calculateSportsbookBetAmounts(100_001, ["1000"], single.maxPayoutIdr, "tunggal"),
    error => error.code === "SPORTSBOOK_PAYOUT_LIMIT" && /tunggal/.test(error.message)
  );
  assert.equal(
    calculateSportsbookBetAmounts(1_000_000, ["25", "20"], parlay.maxPayoutIdr).potentialPayout,
    500_000_000
  );
  assert.throws(
    () => calculateSportsbookBetAmounts(1_000_002, ["25", "20"], parlay.maxPayoutIdr, "mix parlay"),
    error => error.code === "SPORTSBOOK_PAYOUT_LIMIT" && /mix parlay/.test(error.message)
  );
});

test("missing per-type limits fail readiness closed", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR: "" },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("PARLAY_BET_LIMITS_NOT_CONFIGURED"));
  assert.ok(readiness.reasons.includes("RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"));
  assert.equal(readiness.requiredRiskReserveBalance, null);
});

test("payout ceiling and invalid stake are enforced before ledger debit", () => {
  assert.throws(() => calculateSportsbookBetAmounts(10_000, ["2.10"], 20_000),
    error => error.code === "SPORTSBOOK_PAYOUT_LIMIT");
  assert.throws(() => calculateSportsbookBetAmounts(0, ["2.10"], 20_000),
    error => error.code === "SPORTSBOOK_STAKE_INVALID");
});

test("Soccer quota reserve scales to open ticket dates and recent settlement correction dates", () => {
  assert.equal(calculateSoccerResultQuotaRequirement({
    openDateCount: 2, correctionDateCount: 1,
    maxLookbackDays: 2, correctionWatchDays: 7
  }), 106);
  assert.equal(calculateSoccerResultQuotaRequirement({
    openDateCount: 0, correctionDateCount: 0,
    maxLookbackDays: 2, correctionWatchDays: 7
  }), 33);
});

test("member readiness response never discloses global reserve or provider quota balances", () => {
  const response = toMemberSportsbookReadiness({
    enabled: false,
    reasons: ["RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"],
    verifiedMappingCount: 3,
    requiredMappingCount: 3,
    verifiedHtMappingCount: 1,
    requiredHtMappingCount: 1,
    mappingWarnings: [],
    riskReserveBalance: 123456,
    requiredRiskReserveBalance: 5000000000,
    soccerQuota: { used: 700, limit: 800, remaining: 100, requiredCalls: 33 },
    soccerHeartbeatAt: "2026-12-03T00:00:00.000Z",
    settlementHeartbeatAt: "2026-12-03T00:00:00.000Z",
    kickoffCutoffMinutes: 5,
    bettingLimits: {
      single: { minStakeIdr: 10000, maxStakeIdr: 10000000, maxPayoutIdr: 100000000 },
      parlay: { minStakeIdr: 10000, maxStakeIdr: 2000000, maxPayoutIdr: 500000000 }
    }
  });
  assert.deepEqual(response, {
    enabled: false,
    reasons: ["RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"],
    marketMappings: {
      FT: { verified: 3, required: 3, ready: true },
      HT: { verified: 1, required: 1, ready: true }
    },
    mappingWarnings: [],
    kickoffCutoffMinutes: 5,
    bettingLimits: {
      single: { minStakeIdr: 10000, maxStakeIdr: 10000000, maxPayoutIdr: 100000000 },
      parlay: { minStakeIdr: 10000, maxStakeIdr: 2000000, maxPayoutIdr: 500000000 }
    }
  });
});

test("readiness reserves Soccer quota for current ticket demand instead of assuming 780 calls every month", async () => {
  const now = 1_800_000_000_000;
  const options = {
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    loadPendingResultCorrectionCount: async () => 0,
    loadResultPollingDemand: async () => ({ openDateCount: 2, correctionDateCount: 1 }),
    loadRegularV1MappingCount: async () => 0,
    redis: healthyRedis(now, { soccerRemaining: 106 }),
    env: readyEnv, now
  };
  const enough = await getSportsbookBetAcceptanceReadiness(options);
  assert.equal(enough.enabled, true);
  assert.equal(enough.soccerQuota.requiredCalls, 106);
  const insufficient = await getSportsbookBetAcceptanceReadiness({
    ...options, redis: healthyRedis(now, { soccerRemaining: 105 })
  });
  assert.equal(insufficient.enabled, false);
  assert.ok(insufficient.reasons.includes("SOCCER_LIVE_QUOTA_BUDGET_INSUFFICIENT"));
});

test("bet acceptance readiness requires explicit synchronous provider revalidation switch", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: { ...readyEnv, SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED: "false" }, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("PROVIDER_PRICE_REVALIDATION_DISABLED"));
  assert.deepEqual(readiness.reasons, ["PROVIDER_PRICE_REVALIDATION_DISABLED"]);
});

test("pending result reviews on other events do not globally disable healthy sportsbook acceptance", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    loadPendingResultCorrectionCount: async () => 2,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, true);
  assert.equal(readiness.pendingResultCorrectionReviews, 2);
  assert.equal(readiness.reasons.includes("SPORTSBOOK_RESULT_CORRECTION_REVIEW_PENDING"), false);
});
test("event-scoped result review guard blocks only matching events and fails closed on DB read errors", async () => {
  const blockedEventId = "sr:sport_event:9001";
  const healthyEventId = "sr:sport_event:9002";
  let databaseUnavailable = false;
  const client = {
    async query(sql, params) {
      assert.deepEqual(params, [[blockedEventId]]);
      if (databaseUnavailable) throw new Error("database unavailable");
      if (sql.includes("FROM sportsbook_v2_events")) return { rows:[{provider_event_id:blockedEventId}] };
      assert.match(sql, /FROM sportsbook_v2_result_review_events/);
      assert.match(sql, /provider_event_id=ANY\(\$1::text\[\]\)/);
      return { rows:[{provider_event_id:blockedEventId,review_reason:"PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT"}] };
    }
  };
  const healthyClient = {
    async query(sql, params) {
      assert.deepEqual(params, [[healthyEventId]]);
      if (sql.includes("FROM sportsbook_v2_events")) return { rows:[{provider_event_id:healthyEventId}] };
      assert.match(sql, /FROM sportsbook_v2_result_review_events/);
      assert.match(sql, /provider_event_id=ANY\(\$1::text\[\]\)/);
      return { rows:[] };
    }
  };
  const preflightQuery = async (sql, params) => {
    assert.match(sql, /FROM sportsbook_v2_result_review_events/);
    assert.deepEqual(params, [[healthyEventId]]);
    return { rows:[] };
  };
  assert.equal(await assertNoPendingSportsbookEventReview(healthyClient,[healthyEventId]),true);
  assert.equal(await assertNoPendingSportsbookEventReview(preflightQuery,[healthyEventId]),true);
  await assert.rejects(
    assertNoPendingSportsbookEventReview(client,[blockedEventId]),
    error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING" &&
      error.details?.providerEventId === blockedEventId
  );
  databaseUnavailable = true;
  await assert.rejects(
    assertNoPendingSportsbookEventReview(client,[blockedEventId]),
    error => error.code === "SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE"
  );
});


test("bet acceptance fails closed when result review state cannot be read", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    loadPendingResultCorrectionCount: async () => { throw new Error("database unavailable"); },
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE"));
});

test("quota readiness does not double-count current rolling worker and ticket usage", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, {
      monthlyUsed: 527,
      workerRemaining: 300,
      betRevalidationRemaining: 87,
      maxCalls: 800,
      betLimit: 90
    }),
    env: {
      ...readyEnv,
      SPORTSBOOK_POLL_MINUTES: "210",
      SPORTRADAR_DAYS_AHEAD: "3",
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "90"
    },
    now
  });
  assert.equal(readiness.reasons.includes("ODDS_COMPARISON_LIVE_TOTAL_BUDGET_INSUFFICIENT"), false);
});

test("quota readiness fails closed when projected non-worker usage exceeds the global cap", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, {
      monthlyUsed: 740,
      workerRemaining: 300,
      betRevalidationRemaining: 87,
      maxCalls: 800,
      betLimit: 90
    }),
    env: {
      ...readyEnv,
      SPORTSBOOK_POLL_MINUTES: "210",
      SPORTRADAR_DAYS_AHEAD: "3",
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "90"
    },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("ODDS_COMPARISON_LIVE_TOTAL_BUDGET_INSUFFICIENT"));
});

test("quota readiness budgets a three-day Trial horizon using one daily future-date refresh", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: {
      ...readyEnv,
      SPORTRADAR_MAX_CALLS_PER_30_DAYS: "800",
      SPORTRADAR_INITIAL_30_DAY_USAGE: "242",
      SPORTSBOOK_POLL_MINUTES: "180",
      SPORTRADAR_DAYS_AHEAD: "3",
      SPORTSBOOK_POLL_MINUTES: "180",
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "90"
    },
    now
  });
  assert.equal(readiness.enabled, true);
  assert.deepEqual(readiness.reasons, []);
});

test("readiness fails closed when either provider live quota ledger is unreadable", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { malformedQuotaUsage: true }),
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SOCCER_LIVE_QUOTA_USAGE_UNAVAILABLE"));
  assert.ok(readiness.reasons.includes("SPORTRADAR_LIVE_QUOTA_USAGE_UNAVAILABLE"));
});

test("readiness fails closed when live Soccer v4 rolling usage cannot fund the result polling cadence", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { soccerRemaining: 32 }),
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SOCCER_LIVE_QUOTA_BUDGET_INSUFFICIENT"));
});

test("readiness projects worker demand against its rolling cap and preserves ticket reserve", async () => {
  const now = 1_800_000_000_000;
  const healthyProjection = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { workerRemaining: 100, betRevalidationRemaining: 120 }),
    env: readyEnv, now
  });
  assert.equal(healthyProjection.reasons.includes("ODDS_COMPARISON_LIVE_WORKER_BUDGET_INSUFFICIENT"), false);

  const workerBudgetTooSmall = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, {
      monthlyUsed: 350, workerRemaining: 0, betRevalidationRemaining: 450,
      maxCalls: 800, betLimit: 450
    }),
    env: {
      ...readyEnv,
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "450"
    },
    now
  });
  assert.equal(workerBudgetTooSmall.enabled, false);
  assert.ok(workerBudgetTooSmall.reasons.includes("ODDS_COMPARISON_LIVE_WORKER_BUDGET_INSUFFICIENT"));

  const ticketReserveExhausted = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { workerRemaining: 680, betRevalidationRemaining: 0 }),
    env: readyEnv, now
  });
  assert.equal(ticketReserveExhausted.enabled, false);
  assert.ok(ticketReserveExhausted.reasons.includes("PROVIDER_REVALIDATION_LIVE_BUDGET_EXHAUSTED"));
});

test("quota readiness accounts for all configured market pages and ticket reserve", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: {
      ...readyEnv,
      SPORTRADAR_MAX_CALLS_PER_30_DAYS: "1000",
      SPORTRADAR_TARGET_EVENTS: "150",
      SPORTRADAR_MARKET_PAGE_SIZE: "50"
    },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("ODDS_COMPARISON_QUOTA_BUDGET_INSUFFICIENT") ||
    readiness.reasons.includes("PROVIDER_REVALIDATION_QUOTA_BUDGET_INSUFFICIENT"));
});

test("missing provider API key blocks acceptance readiness", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTRADAR_API_KEY: "" },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("PROVIDER_API_KEY_MISSING"));
});

test("missing provider revalidation quota reserve blocks acceptance readiness", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "" },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("PROVIDER_REVALIDATION_QUOTA_BUDGET_INSUFFICIENT"));
});

test("Trial three-day horizon and separate bet reserve fit with a 180-minute refresh cadence", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, {
      maxCalls: 800, betLimit: 90,
      monthlyUsed: 252, workerRemaining: 458, betRevalidationRemaining: 90
    }),
    env: {
      ...readyEnv,
      SPORTRADAR_MAX_CALLS_PER_30_DAYS: "800",
      SPORTRADAR_INITIAL_30_DAY_USAGE: "242",
      SPORTSBOOK_POLL_MINUTES: "180",
      SPORTRADAR_DAYS_AHEAD: "3",
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "90"
    },
    now
  });
  assert.equal(readiness.enabled, true);
  assert.deepEqual(readiness.reasons, []);
});

test("Trial access supports member betting when its independent quotas and all safety gates pass", async () => {
  const now = 1_800_000_000_000;
  const trial = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: {
      ...readyEnv,
      SPORTRADAR_ACCESS_LEVEL: "trial",
      SPORTRADAR_SOCCER_ACCESS_LEVEL: "trial",
      SPORTRADAR_MAX_CALLS_PER_30_DAYS: "800"
    },
    now
  });
  assert.equal(trial.enabled, true);
  assert.deepEqual(trial.reasons, []);

  const unsupported = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTRADAR_ACCESS_LEVEL: "sandbox" },
    now
  });
  assert.equal(unsupported.enabled, false);
  assert.ok(unsupported.reasons.includes("SPORTRADAR_ACCESS_LEVEL_UNSUPPORTED"));

  const pending = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { refreshPending: true }), env: readyEnv, now
  });
  assert.equal(pending.enabled, true);
  assert.deepEqual(pending.reasons, []);
});

test("provider-current validation does not depend on bulk snapshot age", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { lastSuccessAgeMs: 5 * 60 * 1000 + 1 }), env: readyEnv, now
  });
  assert.equal(readiness.enabled, true);
  assert.deepEqual(readiness.reasons, []);
});

test("readiness fails closed when only a subset of the three supported Soccer FT markets is verified", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 2,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SPORTSBOOK_MARKET_MAPPING_INCOMPLETE"));
  assert.equal(readiness.requiredMappingCount, 3);
});

test("no approved verified full-time mapping keeps betting disabled", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 0,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("NO_VERIFIED_MARKET_MAPPINGS"));
});

test("stale Soccer result or settlement worker heartbeat blocks new bets", async () => {
  const now = 1_800_000_000_000;
  const values = new Map([
    [__sportsbookBetting.FEED_STATUS_KEY, JSON.stringify({
      complete: true, quotaLimited: false, errorCount: 0
    })],
    [__sportsbookBetting.SNAPSHOT_KEY, JSON.stringify({ complete: true, refreshPending: false })],
    [__sportsbookBetting.SOCCER_STATUS_KEY, JSON.stringify({ cycleComplete: true })],
    [__sportsbookBetting.SOCCER_HEARTBEAT_KEY, new Date(now - 5 * 60 * 60 * 1000).toISOString()],
    [__sportsbookBetting.SETTLEMENT_STATUS_KEY, JSON.stringify({ healthy: false })],
    [__sportsbookBetting.SETTLEMENT_HEARTBEAT_KEY, new Date(now - 15_000).toISOString()]
  ]);
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: { get: async key => values.get(key) ?? null, eval: async () => [0, 0, 0, 0] },
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SOCCER_RESULTS_HEARTBEAT_STALE"));
  assert.ok(readiness.reasons.includes("SETTLEMENT_WORKER_UNHEALTHY"));
});

test("missing settlement summary blocks bet acceptance", async () => {
  const now = 1_800_000_000_000;
  const redis = healthyRedis(now);
  const values = new Map();
  for (const key of [
    __sportsbookBetting.FEED_STATUS_KEY,
    __sportsbookBetting.SNAPSHOT_KEY,
    __sportsbookBetting.SOCCER_STATUS_KEY,
    __sportsbookBetting.SOCCER_HEARTBEAT_KEY,
    __sportsbookBetting.SETTLEMENT_HEARTBEAT_KEY
  ]) values.set(key, await redis.get(key));
  values.set(__sportsbookBetting.SETTLEMENT_STATUS_KEY, JSON.stringify({ healthy: true }));
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: { get: async key => values.get(key) ?? null, eval: async () => [0, 0, 0, 0] },
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SETTLEMENT_WORKER_SUMMARY_INVALID"));
});

test("incomplete or malformed settlement summary blocks bet acceptance", async () => {
  const now = 1_800_000_000_000;
  for (const settlementSummary of [
    { liquidityBlocked: "0" },
    { liquidityBlocked: -1 },
    { liquidityBlocked: Number.NaN }
  ]) {
    const readiness = await getReadiness({
      loadMappingCount: async () => 3,
      loadRiskReserveBalance: async () => 500_000_000,
      redis: healthyRedis(now, { settlementSummary }),
      env: readyEnv, now
    });
    assert.equal(readiness.enabled, false);
    assert.ok(readiness.reasons.includes("SETTLEMENT_WORKER_SUMMARY_INVALID"));
  }
});

test("automatic result handling does not add an operator-review readiness gate", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { settlementSummary: { liquidityBlocked: 0 } }),
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, true);
  assert.equal(readiness.reasons.includes("SETTLEMENT_WORKER_UNHEALTHY"), false);
});

test("incomplete Soccer v4 result pagination blocks bet acceptance", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { soccerPaginationComplete: false }),
    env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SOCCER_RESULTS_WORKER_UNHEALTHY"));
});

test("readiness and worker share the same two-day Soccer lookback quota default", async () => {
  const now = 1_800_000_000_000;
  const env = { ...readyEnv };
  delete env.SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS;
  env.SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS = "780";
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env, now
  });
  assert.equal(readiness.enabled, true);
  assert.deepEqual(readiness.reasons, []);
});

test("insufficient independent Soccer product quota blocks bet acceptance", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "20" },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("SOCCER_QUOTA_BUDGET_INSUFFICIENT"));
});

test("unfunded sportsbook risk reserve blocks bet acceptance before any ticket is placed", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 499_989_999,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"));
  assert.equal(readiness.riskReserveBalance, 499_989_999);
  assert.equal(readiness.requiredRiskReserveBalance, 499_990_000);
});

test("per-ticket provider schedule validation replaces a separate Daily Schedules readiness count", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCount: async () => 3,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(readiness.enabled, true);
  assert.deepEqual(readiness.reasons, []);
});


test("effective bet acceptance requires fresh bettable feed selections", () => {
  const globalReadiness = {
    enabled: true,
    reasons: [],
    bettingLimits: { single: { configured: true } }
  };
  const staleFeed = { betAcceptanceEnabled: false };
  const result = combineSportsbookReadinessWithFeed(globalReadiness, staleFeed);

  assert.equal(result.enabled, false);
  assert.equal(result.hasFreshBettableSelection, false);
  assert.ok(result.reasons.includes("NO_FRESH_BETTABLE_SELECTIONS"));
  assert.deepEqual(result.bettingLimits, globalReadiness.bettingLimits);
});

test("effective bet acceptance remains enabled only when global readiness and fresh feed both pass", () => {
  const globalReadiness = { enabled: true, reasons: [] };
  const freshFeed = { betAcceptanceEnabled: true };
  const result = combineSportsbookReadinessWithFeed(globalReadiness, freshFeed);

  assert.equal(result.enabled, true);
  assert.equal(result.hasFreshBettableSelection, true);
  assert.deepEqual(result.reasons, []);
});

test("fresh feed selections cannot override a failed global readiness gate", () => {
  const globalReadiness = {
    enabled: false,
    reasons: ["RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"]
  };
  const freshFeed = { betAcceptanceEnabled: true };
  const result = combineSportsbookReadinessWithFeed(globalReadiness, freshFeed);

  assert.equal(result.enabled, false);
  assert.equal(result.hasFreshBettableSelection, true);
  assert.deepEqual(result.reasons, ["RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"]);
});


test("readiness never counts OC Core-derived v2 Soccer HT mappings", async () => {
  const now = 1_800_000_000_000;
  const partial = await getReadiness({
    loadMappingCounts: async () => ({ FT: 3, HT: 2 }),
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(partial.enabled, true);
  assert.equal(partial.verifiedMappingCount, 3);
  assert.equal(partial.verifiedHtMappingCount, 0);
  assert.equal(partial.htMappingsReady, false);
  assert.deepEqual(partial.mappingWarnings, ["HT_MARKET_MAPPING_NOT_YET_VERIFIED"]);

  const complete = await getReadiness({
    loadMappingCounts: async () => ({ FT: 3, HT: 3 }),
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now), env: readyEnv, now
  });
  assert.equal(complete.verifiedHtMappingCount, 0);
  assert.equal(complete.htMappingsReady, false);
  assert.deepEqual(complete.mappingWarnings, ["HT_MARKET_MAPPING_NOT_YET_VERIFIED"]);
});


test("required HT go-live blocks when Regular v1 source is disabled", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: { ...readyEnv, SPORTSBOOK_REQUIRE_HT_MAPPINGS: "true" },
    now
  });
  assert.equal(readiness.enabled, false);
  assert.ok(readiness.reasons.includes("REGULAR_V1_SOURCE_DISABLED"));
  assert.ok(readiness.reasons.includes("REGULAR_V1_HT_MAPPING_NOT_VERIFIED"));
});

test("required Regular v1 HT mapping and worker health block go-live until ready", async () => {
  const now = 1_800_000_000_000;
  const env = {
    ...readyEnv,
    SPORTRADAR_REGULAR_ENABLED: "true",
    SPORTSBOOK_REQUIRE_HT_MAPPINGS: "true",
    SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED: "true",
    SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS: "1000",
    SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_REGULAR_REVALIDATION_MAX_CALLS_PER_30_DAYS: "120"
  };
  const noMapping = await getReadiness({
    loadRegularV1MappingCount: async () => 0,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { regularV1Status: { healthy: true, complete: true } }),
    env, now
  });
  assert.equal(noMapping.enabled, false);
  assert.ok(noMapping.reasons.includes("REGULAR_V1_HT_MAPPING_NOT_VERIFIED"));

  const unhealthyWorker = await getReadiness({
    loadRegularV1MappingCount: async () => 1,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env, now
  });
  assert.equal(unhealthyWorker.enabled, false);
  assert.ok(unhealthyWorker.reasons.includes("REGULAR_V1_WORKER_UNHEALTHY"));

  const ready = await getReadiness({
    loadRegularV1MappingCount: async () => 1,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now, { regularV1Status: { healthy: true, complete: true } }),
    env, now
  });
  assert.equal(ready.enabled, true, JSON.stringify(ready.reasons));
  assert.equal(ready.verifiedMappingCount, 3);
  assert.equal(ready.verifiedHtMappingCount, 1);
});

test("Regular v1 mapping readiness is counted independently from retired Prematch v2 HT mappings", async () => {
  const now = 1_800_000_000_000;
  const readiness = await getReadiness({
    loadMappingCounts: async () => ({ FT:3, HT:3 }),
    loadRegularV1MappingCount: async () => 1,
    loadRiskReserveBalance: async () => 500_000_000,
    redis: healthyRedis(now),
    env: {
      ...readyEnv,
      SPORTRADAR_REGULAR_ENABLED: "true",
      SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED: "true",
      SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS: "1000",
      SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE: "0",
      SPORTRADAR_REGULAR_REVALIDATION_MAX_CALLS_PER_30_DAYS: "120"
    },
    now
  });
  assert.equal(readiness.enabled,true);
  assert.equal(readiness.verifiedMappingCount,3);
  assert.equal(readiness.verifiedHtMappingCount,1);
  assert.equal(readiness.requiredHtMappingCount,1);
  assert.equal(readiness.htMappingsReady,true);
  assert.deepEqual(readiness.mappingWarnings,[]);
});
