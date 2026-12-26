import test from "node:test";
import assert from "node:assert/strict";
import {
  decimalOddsToMicros, priceMarket, balanceMarketLiability,
  createAutoBetstop, assertMarketAcceptingBets, assertFreshInternalFixture,
  readSportsbookRiskGuardLimits, assertSportsbookRiskExposure, assertSportsbookEventLiability, evaluateOddsMovement
} from "../src/sportsbook-next/internal-odds-engine.js";
import { createInternalSportsbookMarket } from "../src/sportsbook-next/internal-market-service.js";

const oneXTwo = [
  { key: "HOME", fairProbability: 0.5 },
  { key: "DRAW", fairProbability: 0.25 },
  { key: "AWAY", fairProbability: 0.25 }
];

test("decimal odds parser uses exact six-decimal integer representation", () => {
  assert.equal(decimalOddsToMicros("2.125"), 2_125_000n);
  assert.throws(() => decimalOddsToMicros("1.00"), { code: "INTERNAL_ODDS_OUT_OF_RANGE" });
  assert.throws(() => decimalOddsToMicros("2.1234567"), { code: "INTERNAL_ODDS_FORMAT_INVALID" });
});

test("internal 1X2 prices apply a bounded proportional margin", () => {
  const prices = priceMarket({ marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500 });
  assert.deepEqual(prices.map(row => row.key), ["HOME", "DRAW", "AWAY"]);
  assert.ok(Number(prices[0].oddsDecimal) < 2);
  assert.equal(prices[1].oddsDecimal, prices[2].oddsDecimal);
});

test("Asian handicap and totals support two-outcome prices", () => {
  for (const marketType of ["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]) {
    const result = priceMarket({
      marketType, selections: [
        { key: "OVER_OR_HOME", fairProbability: 0.52 },
        { key: "UNDER_OR_AWAY", fairProbability: 0.48 }
      ], marginBps: 450
    });
    assert.equal(result.length, 2);
    assert.ok(result.every(row => Number(row.oddsDecimal) > 1));
  }
});

test("invalid probability sum, market shape and margin are rejected", () => {
  assert.throws(() => priceMarket({
    marketType: "SOCCER_1X2_3WAY",
    selections: [{ key: "H", fairProbability: 0.5 }, { key: "D", fairProbability: 0.3 }, { key: "A", fairProbability: 0.3 }],
    marginBps: 500
  }), { code: "INTERNAL_MARKET_PROBABILITIES_NOT_NORMALIZED" });
  assert.throws(() => priceMarket({ marketType: "OTHER", selections: oneXTwo, marginBps: 500 }), { code: "INTERNAL_MARKET_TYPE_UNSUPPORTED" });
  assert.throws(() => priceMarket({ marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 0 }), { code: "INTERNAL_MARGIN_OUT_OF_RANGE" });
});

test("liability balancing lowers odds on the most exposed selection", () => {
  const balanced = balanceMarketLiability({
    marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500,
    exposureBySelection: { HOME: 1_000_000, DRAW: 100_000, AWAY: 100_000 }
  });
  assert.ok(Number(balanced.find(row => row.key === "HOME").oddsDecimal) <
    Number(balanced.find(row => row.key === "DRAW").oddsDecimal));
  assert.ok(Math.abs(balanced.reduce((sum, row) => sum + row.adjustedProbability, 0) - 1) < 1e-9);
});

test("liability balancing requires complete nonnegative integer exposure", () => {
  assert.throws(() => balanceMarketLiability({
    marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500,
    exposureBySelection: { HOME: 10, DRAW: 5 }
  }), { code: "INTERNAL_EXPOSURE_INVALID" });
});

test("incident betstop is idempotency-key ready and validates event and incident", () => {
  const stop = createAutoBetstop({
    eventId: "sr:sport_event:123", incidentType: "RED_CARD",
    reason: "Red card detected", now: "2026-12-15T10:00:00.000Z"
  });
  assert.equal(stop.active, true);
  assert.equal(stop.incidentType, "RED_CARD");
  assert.throws(() => createAutoBetstop({
    eventId: "123", incidentType: "GOAL", reason: "goal"
  }), { code: "INTERNAL_BETSTOP_EVENT_INVALID" });
});

test("internal pricing and ticket acceptance require fresh provider and local fixture timestamps",()=>{
  const now=Date.parse("2026-12-15T10:00:00.000Z");
  const fresh={
    snapshotAt:"2026-12-15T09:59:30.000Z",
    providerGeneratedAt:"2026-12-15T09:59:00.000Z",
    maxAgeSeconds:900,now
  };
  assert.equal(assertFreshInternalFixture(fresh),true);
  assert.throws(()=>assertFreshInternalFixture({
    ...fresh,providerGeneratedAt:"2026-12-15T09:44:59.000Z"
  }),{code:"INTERNAL_FIXTURE_STALE"});
  assert.throws(()=>assertFreshInternalFixture({
    ...fresh,snapshotAt:null
  }),{code:"INTERNAL_FIXTURE_STALE"});
  assert.throws(()=>assertFreshInternalFixture({
    ...fresh,providerGeneratedAt:"2026-12-15T10:01:01.000Z"
  }),{code:"INTERNAL_FIXTURE_STALE"});
  assert.throws(()=>assertFreshInternalFixture({
    ...fresh,maxAgeSeconds:0
  }),{code:"INTERNAL_FIXTURE_FRESHNESS_CONFIG_INVALID"});
});

test("bet acceptance rejects suspended, live, betstopped and expired markets", () => {
  const base = {
    marketActive: true, eventStatus: "not_started", betstopActive: false,
    oddsStatus: "ACTIVE", now: Date.parse("2026-12-15T10:00:00Z"),
    oddsExpiresAt: "2026-12-15T10:01:00Z"
  };
  assert.equal(assertMarketAcceptingBets(base), true);
  assert.throws(() => assertMarketAcceptingBets({ ...base, betstopActive: true }), { code: "INTERNAL_BETSTOP_ACTIVE" });
  assert.throws(() => assertMarketAcceptingBets({ ...base, eventStatus: "live" }), { code: "INTERNAL_EVENT_NOT_PREMATCH" });
  assert.throws(() => assertMarketAcceptingBets({ ...base, oddsExpiresAt: "2026-12-15T09:59:00Z" }), { code: "INTERNAL_ODDS_EXPIRED" });
});


test("extreme favourites retain valid decimal prices with a feasibility-capped margin", () => {
  const prices=priceMarket({
    marketType:"SOCCER_TOTALS_2WAY",marginBps:500,
    selections:[
      {key:"OVER",fairProbability:0.97},
      {key:"UNDER",fairProbability:0.03}
    ]
  });
  assert.ok(prices.every(row=>Number(row.oddsDecimal)>=1.01));
  assert.ok(Number(prices[0].oddsDecimal)<=1.011);
  assert.ok(Number(prices[1].oddsDecimal)>25);
  assert.throws(()=>priceMarket({
    marketType:"SOCCER_TOTALS_2WAY",marginBps:500,
    selections:[
      {key:"OVER",fairProbability:0.995},
      {key:"UNDER",fairProbability:0.005}
    ]
  }),{code:"INTERNAL_ODDS_OUT_OF_RANGE"});
});


test("four aggregate risk limits are mandatory and event liability is enforced atomically", () => {
  const limits = readSportsbookRiskGuardLimits({
    SPORTSBOOK_MAX_STAKE: "1000000",
    SPORTSBOOK_MAX_MEMBER_EXPOSURE: "5000000",
    SPORTSBOOK_MAX_MARKET_LIABILITY: "10000000",
    SPORTSBOOK_MAX_EVENT_LIABILITY: "15000000"
  });
  assert.equal(limits.configured,true);
  assert.equal(limits.maxStake,1_000_000);
  assert.equal(limits.maxEventLiability,15_000_000);
  assert.equal(assertSportsbookRiskExposure({
    stake:100_000,maxStake:limits.maxStake,
    currentMemberExposure:0,newMemberExposure:200_000,
    maxMemberExposure:limits.maxMemberExposure,
    currentMarketLiability:0,newMarketLiability:200_000,
    maxMarketLiability:limits.maxMarketLiability
  }),true);
  assert.throws(()=>assertSportsbookRiskExposure({
    stake:1_000_001,maxStake:limits.maxStake,
    currentMemberExposure:0,newMemberExposure:1,
    maxMemberExposure:limits.maxMemberExposure,
    currentMarketLiability:0,newMarketLiability:1,
    maxMarketLiability:limits.maxMarketLiability
  }),{code:"SPORTSBOOK_MAX_STAKE_EXCEEDED"});
  assert.throws(()=>assertSportsbookRiskExposure({
    stake:100_000,maxStake:limits.maxStake,
    currentMemberExposure:4_900_000,newMemberExposure:200_000,
    maxMemberExposure:limits.maxMemberExposure,
    currentMarketLiability:0,newMarketLiability:1,
    maxMarketLiability:limits.maxMarketLiability
  }),{code:"SPORTSBOOK_MAX_MEMBER_EXPOSURE_EXCEEDED"});
  assert.throws(()=>assertSportsbookRiskExposure({
    stake:100_000,maxStake:limits.maxStake,
    currentMemberExposure:0,newMemberExposure:1,
    maxMemberExposure:limits.maxMemberExposure,
    currentMarketLiability:0,newMarketLiability:10_000_001,
    maxMarketLiability:limits.maxMarketLiability
  }),{code:"SPORTSBOOK_MAX_MARKET_LIABILITY_EXCEEDED"});
  assert.equal(assertSportsbookEventLiability({
    currentEventLiability:8_000_000,newEventLiability:2_000_000,
    maxEventLiability:10_000_000
  }),true);
  assert.throws(()=>assertSportsbookEventLiability({
    currentEventLiability:9_000_000,newEventLiability:2_000_000,
    maxEventLiability:10_000_000
  }),{code:"SPORTSBOOK_MAX_EVENT_LIABILITY_EXCEEDED"});
  assert.throws(()=>assertSportsbookEventLiability({
    currentEventLiability:0,newEventLiability:1,maxEventLiability:0
  }),{code:"SPORTSBOOK_EVENT_LIABILITY_CONFIG_INVALID"});
  assert.equal(readSportsbookRiskGuardLimits({}).configured,false);
  assert.equal(readSportsbookRiskGuardLimits({
    SPORTSBOOK_MAX_STAKE:"0",
    SPORTSBOOK_MAX_MEMBER_EXPOSURE:"not-a-number",
    SPORTSBOOK_MAX_MARKET_LIABILITY:"1.5",
    SPORTSBOOK_MAX_EVENT_LIABILITY:"-1"
  }).configured,false);
});


test("odds movement guard accepts bounded changes and rejects sudden price jumps", () => {
  const previousSelections = [
    { key: "HOME", oddsDecimal: "2.0000" },
    { key: "DRAW", oddsDecimal: "3.5000" },
    { key: "AWAY", oddsDecimal: "4.0000" }
  ];
  const bounded = evaluateOddsMovement({
    previousSelections,
    nextSelections: [
      { key: "HOME", oddsDecimal: "2.2000" },
      { key: "DRAW", oddsDecimal: "3.4000" },
      { key: "AWAY", oddsDecimal: "4.1000" }
    ],
    maxMovementBps: 2000
  });
  assert.equal(bounded.allowed, true);
  assert.equal(bounded.largestMovementBps, 1000);
  const jump = evaluateOddsMovement({
    previousSelections,
    nextSelections: [
      { key: "HOME", oddsDecimal: "2.5000" },
      { key: "DRAW", oddsDecimal: "3.5000" },
      { key: "AWAY", oddsDecimal: "4.0000" }
    ],
    maxMovementBps: 2000
  });
  assert.equal(jump.allowed, false);
  assert.equal(jump.largestMovementBps, 2500);
  assert.throws(() => evaluateOddsMovement({
    previousSelections,
    nextSelections: [{ key: "HOME", oddsDecimal: "2.1" }],
    maxMovementBps: 2000
  }), { code: "INTERNAL_ODDS_MOVEMENT_SELECTION_MISMATCH" });
  assert.throws(() => evaluateOddsMovement({
    previousSelections,
    nextSelections: previousSelections,
    maxMovementBps: 6000
  }), { code: "INTERNAL_ODDS_MOVEMENT_INPUT_INVALID" });
});


test("uncalibrated HT Asian Handicap and totals are rejected before database access", async () => {
  const selectionsByMarket = {
    SOCCER_ASIAN_HANDICAP_2WAY: [
      { selectionCode: "HOME_HANDICAP", fairProbability: 0.52 },
      { selectionCode: "AWAY_HANDICAP", fairProbability: 0.48 }
    ],
    SOCCER_TOTALS_2WAY: [
      { selectionCode: "OVER", fairProbability: 0.52 },
      { selectionCode: "UNDER", fairProbability: 0.48 }
    ]
  };
  for (const [marketCode, selections] of Object.entries(selectionsByMarket)) {
    await assert.rejects(
      createInternalSportsbookMarket({
        actorType: "OWNER",
        input: {
          providerEventId: "sr:sport_event:12345",
          marketCode,
          periodCode: "HT",
          lineValue: 0.5,
          marginBps: 500,
          selections
        }
      }),
      error => error?.code === "INTERNAL_HT_MARKET_NOT_CALIBRATED"
    );
  }
});
