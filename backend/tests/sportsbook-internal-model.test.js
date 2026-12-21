import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateAdaptiveModelBlendBps, calculateSoccerFairMarkets, calculateAsianSettlementProbabilities, updateEloRatings, rebuildEloRatingsFromResults, evaluateCategoricalForecasts, evaluateAsianMarketForecasts, shouldPublishInternalSoccerMarket
} from "../src/sportsbook-next/internal-soccer-model.js";

test("internal Elo update is zero-sum and rewards the stronger-than-expected result", () => {
  const level = updateEloRatings({
    homeRating:1500,awayRating:1500,homeScore:2,awayScore:0
  });
  assert.ok(level.homeRating > 1500);
  assert.ok(level.awayRating < 1500);
  assert.equal(Number((level.homeRating+level.awayRating).toFixed(4)),3000);
  const upset = updateEloRatings({
    homeRating:1300,awayRating:1700,homeScore:2,awayScore:0
  });
  assert.ok(upset.change > level.change);
});

test("Poisson model emits normalized FT/HT 1X2, Asian Handicap and totals fair probabilities", () => {
  const result = calculateSoccerFairMarkets({
    homeRating:1580,awayRating:1460,
    homeMatches:12,awayMatches:11,
    homeGoalsFor:22,homeGoalsAgainst:13,
    awayGoalsFor:14,awayGoalsAgainst:17
  });
  assert.ok(result.expectedHomeGoals > 0);
  assert.ok(result.expectedAwayGoals > 0);
  assert.equal(result.markets.length,88);
  for (const market of result.markets) {
    assert.ok(["FT","HT"].includes(market.periodCode));
    const expected = market.marketCode === "SOCCER_1X2_3WAY" ? 3 : 2;
    assert.equal(market.selections.length,expected);
    assert.ok(market.selections.every(item =>
      Number.isFinite(item.fairProbability) &&
      item.fairProbability > 0 && item.fairProbability < 1
    ));
    const sum = market.selections.reduce((total,item)=>total+item.fairProbability,0);
    assert.ok(Math.abs(sum-1)<1e-6,market.marketCode+" "+market.periodCode+" probability sum "+sum);
  }
  assert.ok(result.markets.some(m=>m.marketCode==="SOCCER_1X2_3WAY"&&m.periodCode==="FT"));
  assert.ok(result.markets.some(m=>m.marketCode==="SOCCER_1X2_3WAY"&&m.periodCode==="HT"));
  assert.ok(result.markets.some(m=>m.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"));
  assert.ok(result.markets.some(m=>m.marketCode==="SOCCER_TOTALS_2WAY"));
});

test("model rejects invalid expected-goal parameters and Elo score inputs", () => {
  assert.throws(()=>calculateSoccerFairMarkets({homeGoalBaseline:0}),/INTERNAL_MODEL_INPUT_INVALID/);
  assert.throws(()=>updateEloRatings({
    homeRating:1500,awayRating:1500,homeScore:-1,awayScore:0
  }),/INTERNAL_ELO_INPUT_INVALID/);
});

test("quarter-line fair probabilities use full/half win, push and loss settlement states", () => {
  const matrix = [
    {home:0,away:0,p:0.25},
    {home:1,away:0,p:0.25},
    {home:0,away:1,p:0.25},
    {home:2,away:0,p:0.25}
  ];
  const ah = calculateAsianSettlementProbabilities(matrix,{
    marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.25
  });
  assert.equal(ah.first.HALF_LOSS,0.25);
  assert.equal(ah.first.FULL_WIN,0.5);
  assert.equal(ah.first.FULL_LOSS,0.25);
  assert.ok(Math.abs(ah.first.fairProbability+ah.second.fairProbability-1)<1e-8);

  const totalsMatrix = [
    {home:0,away:0,p:0.1},{home:1,away:0,p:0.1},{home:0,away:1,p:0.1},
    {home:2,away:0,p:0.4},{home:3,away:0,p:0.3}
  ];
  const totals = calculateAsianSettlementProbabilities(totalsMatrix,{
    marketCode:"SOCCER_TOTALS_2WAY",lineValue:1.75
  });
  assert.ok(Math.abs(totals.first.HALF_WIN-0.4)<1e-12);
  assert.ok(Math.abs(totals.first.FULL_WIN-0.3)<1e-12);
  assert.ok(Math.abs(totals.first.FULL_LOSS-0.3)<1e-12);
  assert.ok(Math.abs(totals.first.fairProbability+totals.second.fairProbability-1)<1e-8);

  const wholeLine=calculateAsianSettlementProbabilities([
    {home:0,away:0,p:0.2},{home:1,away:0,p:0.3},{home:2,away:0,p:0.5}
  ],{marketCode:"SOCCER_TOTALS_2WAY",lineValue:1});
  assert.ok(Math.abs(wholeLine.first.PUSH-0.3)<1e-12);
});

test("model publishes complete FT and HT quarter-line ladders", () => {
  const result=calculateSoccerFairMarkets();
  for(const period of ["FT","HT"]){
    const totals=result.markets.filter(m=>m.periodCode===period&&m.marketCode==="SOCCER_TOTALS_2WAY");
    const handicaps=result.markets.filter(m=>m.periodCode===period&&m.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY");
    const expectedTotals = period === "FT"
      ? [0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3,3.25,3.5,3.75,4]
      : [0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3];
    assert.deepEqual(totals.map(m=>m.lineValue),expectedTotals);
    assert.ok(totals.every(m=>m.selections.length===2));
    assert.ok(handicaps.some(m=>m.lineValue===-0.25));
    assert.ok(handicaps.some(m=>m.lineValue===-0.75));
  }
});

test("hybrid pricing de-vigs complete markets and blends aligned probabilities", async () => {
  const { devigDecimalOdds, blendFairProbabilities } = await import("../src/sportsbook-next/hybrid-pricing.js");
  const source = devigDecimalOdds(["1.90","1.90"]);
  assert.ok(Math.abs(source.overround - (2/1.9)) < 1e-12);
  assert.ok(Math.abs(source.fairProbabilities[0] - 0.5) < 1e-12);
  const threeWay = devigDecimalOdds(["2.10","3.40","3.60"]);
  assert.ok(Math.abs(threeWay.fairProbabilities.reduce((sum,p)=>sum+p,0)-1)<1e-12);
  const blended = blendFairProbabilities({
    marketProbabilities:[0.5,0.5],
    modelProbabilities:[0.6,0.4],
    marketWeight:0.9,modelWeight:0.1
  });
  assert.ok(Math.abs(blended.probabilities[0]-0.51)<1e-12);
  assert.ok(Math.abs(blended.probabilities[1]-0.49)<1e-12);
  assert.throws(()=>devigDecimalOdds(["1.01"]),/HYBRID_ODDS_SELECTION_COUNT_INVALID/);
  assert.throws(()=>blendFairProbabilities({
    marketProbabilities:[0.5,0.5],modelProbabilities:[0.9,0.1],
    marketWeight:0.9,modelWeight:0.1,maxProbabilityDelta:0.2
  }),/HYBRID_MODEL_MARKET_DIVERGENCE/);
});


test("small-sample team goal rates are shrunk toward the league prior", () => {
  const sparse=calculateSoccerFairMarkets({
    homeRating:1850,awayRating:1150,
    homeMatches:1,awayMatches:1,
    homeGoalsFor:5,homeGoalsAgainst:4,
    awayGoalsFor:0,awayGoalsAgainst:5
  });
  assert.ok(sparse.expectedHomeGoals < 2.5, "one extreme result must not saturate home expected goals");
  assert.ok(sparse.expectedAwayGoals < 2.0, "one extreme result must not saturate away expected goals");
  assert.ok(sparse.expectedHomeGoals+sparse.expectedAwayGoals < 4.5,
    "sparse samples must not create an extreme total-goals expectation");
});

test("unearned Elo differences are ignored until both teams have a verified sample", () => {
  const noSample=calculateSoccerFairMarkets({
    homeRating:1900,awayRating:1100,homeMatches:0,awayMatches:0
  });
  const neutral=calculateSoccerFairMarkets();
  assert.equal(noSample.expectedHomeGoals,neutral.expectedHomeGoals);
  assert.equal(noSample.expectedAwayGoals,neutral.expectedAwayGoals);
});

test("the full-time totals ladder remains priceable for sparse-sample fixtures", async () => {
  const { priceMarket } = await import("../src/sportsbook-next/internal-odds-engine.js");
  const result=calculateSoccerFairMarkets({
    homeRating:1850,awayRating:1150,
    homeMatches:1,awayMatches:1,
    homeGoalsFor:5,homeGoalsAgainst:4,
    awayGoalsFor:0,awayGoalsAgainst:5
  });
  const totals=result.markets.filter(m=>m.periodCode==="FT"&&m.marketCode==="SOCCER_TOTALS_2WAY");
  assert.equal(totals.length,16);
  for(const market of totals){
    const prices=priceMarket({
      marketType:"SOCCER_TOTALS_2WAY",marginBps:500,
      selections:market.selections.map(item=>({
        key:item.selectionCode,fairProbability:item.fairProbability
      }))
    });
    assert.equal(prices.length,2);
    assert.ok(prices.every(item=>Number(item.oddsDecimal)<=1000));
  }
});

test("Regular v1 model blend scales down when either team has sparse verified history", () => {
  const weight=(homeMatches,awayMatches)=>calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches,awayMatches
  });
  assert.equal(weight(0,0),0);
  assert.equal(weight(10,0),0);
  assert.equal(weight(1,1),100);
  assert.equal(weight(2,2),200);
  assert.equal(weight(5,10),707);
  assert.equal(weight(10,10),1000);
  assert.equal(weight(25,40),1000);
  assert.throws(()=>calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches:-1,awayMatches:2
  }),/INTERNAL_MODEL_BLEND_CONFIDENCE_INPUT_INVALID/);
});


test("categorical forecast evaluator reports multiclass Brier, log loss and reliability bins", () => {
  const result=evaluateCategoricalForecasts([
    {probabilities:{HOME:0.7,DRAW:0.2,AWAY:0.1},actual:"HOME"},
    {probabilities:{HOME:0.2,DRAW:0.5,AWAY:0.3},actual:"AWAY"}
  ]);
  assert.equal(result.count,2);
  assert.ok(Math.abs(result.multiclassBrier-0.46)<1e-12);
  assert.ok(Math.abs(result.logLoss-(-Math.log(0.7)-Math.log(0.3))/2)<1e-12);
  assert.equal(result.accuracy,0.5);
  assert.equal(result.calibration.HOME.count,2);
  assert.equal(result.calibration.AWAY.observedRate,0.5);
  assert.throws(()=>evaluateCategoricalForecasts([
    {probabilities:{HOME:0.5,DRAW:0.5,AWAY:0},actual:"HOME"}
  ]),/INTERNAL_FORECAST_EVALUATION_PROBABILITY_INVALID/);
});


test("Asian market evaluation weights half outcomes and excludes pushes",()=>{
  const result=evaluateAsianMarketForecasts([
    {
      marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.25,
      homeScore:0,awayScore:0,
      selections:[
        {selectionCode:"HOME_HANDICAP",fairProbability:0.6},
        {selectionCode:"AWAY_HANDICAP",fairProbability:0.4}
      ]
    },
    {
      marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.25,
      homeScore:1,awayScore:1,
      selections:[
        {selectionCode:"OVER",fairProbability:0.45},
        {selectionCode:"UNDER",fairProbability:0.55}
      ]
    }
  ]);
  assert.equal(result.fixtures,2);
  assert.equal(result.halfLosses,2);
  assert.equal(result.halfWins,2);
  assert.equal(result.pushes,0);
  assert.equal(result.weightedSelections,2);
  assert.ok(Number.isFinite(result.brier));
  assert.ok(Number.isFinite(result.logLoss));
});

test("Asian market evaluation rejects invalid lines and malformed probabilities",()=>{
  assert.throws(()=>evaluateAsianMarketForecasts([{
    marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.3,homeScore:1,awayScore:1,
    selections:[
      {selectionCode:"OVER",fairProbability:0.5},
      {selectionCode:"UNDER",fairProbability:0.5}
    ]
  }]),/INTERNAL_MODEL_LINE_INVALID/);
  assert.throws(()=>evaluateAsianMarketForecasts([{
    marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.5,homeScore:1,awayScore:1,
    selections:[
      {selectionCode:"OVER",fairProbability:0},
      {selectionCode:"UNDER",fairProbability:0.5}
    ]
  }]),/INTERNAL_ASIAN_EVALUATION_PROBABILITY_INVALID/);
});


test("market publication fails closed for cold-start FT and uncalibrated HT model-only prices",()=>{
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"FT",hasBaseline:false,homeMatches:2,awayMatches:20
  }),false);
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"FT",hasBaseline:false,homeMatches:3,awayMatches:3
  }),true);
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"FT",hasBaseline:true,homeMatches:0,awayMatches:0
  }),true);
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"HT",hasBaseline:false,homeMatches:20,awayMatches:20
  }),false);
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:true,homeMatches:20,awayMatches:20
  }),true);
  for(const marketCode of ["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"]){
    assert.equal(shouldPublishInternalSoccerMarket({
      periodCode:"HT",marketCode,hasBaseline:true,homeMatches:20,awayMatches:20
    }),false);
  }
  assert.throws(()=>shouldPublishInternalSoccerMarket({
    periodCode:"LIVE",hasBaseline:false,homeMatches:3,awayMatches:3
  }),/INTERNAL_MODEL_PUBLICATION_PERIOD_INVALID/);
});


test("Elo history replay is chronological and independent of input order", () => {
  const rows = [
    { provider_event_id:"event-2", home_team_id:"team-a", away_team_id:"team-c", home_score:1, away_score:0, scheduled_at:"2026-12-02T12:00:00Z" },
    { provider_event_id:"event-1", home_team_id:"team-a", away_team_id:"team-b", home_score:0, away_score:1, scheduled_at:"2026-12-01T12:00:00Z" }
  ];
  const replay = rebuildEloRatingsFromResults(rows);
  const reversed = rebuildEloRatingsFromResults([...rows].reverse());
  assert.deepEqual(replay, reversed);
  assert.deepEqual(replay.results.map(row => row.providerEventId), ["event-1","event-2"]);
  assert.ok(replay.results[1].homeEloBefore < 1500,
    "the later fixture must start from the earlier verified loss");
});

test("a corrected earlier score changes every downstream Elo baseline on replay", () => {
  const base = [
    { provider_event_id:"event-1", home_team_id:"team-a", away_team_id:"team-b", home_score:0, away_score:1, scheduled_at:"2026-12-01T12:00:00Z" },
    { provider_event_id:"event-2", home_team_id:"team-a", away_team_id:"team-c", home_score:1, away_score:0, scheduled_at:"2026-12-02T12:00:00Z" }
  ];
  const corrected = base.map(row => row.provider_event_id === "event-1"
    ? { ...row, home_score:2, away_score:0 }
    : row);
  const before = rebuildEloRatingsFromResults(base);
  const after = rebuildEloRatingsFromResults(corrected);
  assert.notEqual(before.results[1].homeEloBefore, after.results[1].homeEloBefore);
  assert.ok(after.results[1].homeEloBefore > before.results[1].homeEloBefore,
    "correcting the first match from a loss to a win must raise the next rating baseline");
});

test("Elo history replay rejects duplicate or malformed result rows", () => {
  const row = {
    provider_event_id:"event-1",home_team_id:"team-a",away_team_id:"team-b",
    home_score:1,away_score:0,scheduled_at:"2026-12-01T12:00:00Z"
  };
  assert.throws(() => rebuildEloRatingsFromResults([row,row]), /INTERNAL_ELO_REPLAY_DUPLICATE_EVENT/);
  assert.throws(() => rebuildEloRatingsFromResults([{...row,home_score:-1}]), /INTERNAL_ELO_REPLAY_ROW_INVALID/);
});
