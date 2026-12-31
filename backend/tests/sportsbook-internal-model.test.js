import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateSoccerFairMarkets, calculateAsianSettlementProbabilities, updateEloRatings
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


test("baseline-aligned line selection chooses only available exact market lines", async () => {
  const { selectMainSoccerMarkets } = await import("../src/sportsbook-next/internal-soccer-model.js");
  const market=(marketCode,lineValue,probability,periodCode="FT")=>({
    marketCode,periodCode,lineValue,
    selections:[
      {selectionCode:marketCode==="SOCCER_TOTALS_2WAY"?"OVER":"HOME_HANDICAP",fairProbability:probability},
      {selectionCode:marketCode==="SOCCER_TOTALS_2WAY"?"UNDER":"AWAY_HANDICAP",fairProbability:1-probability}
    ]
  });
  const totals=[market("SOCCER_TOTALS_2WAY",2.25,0.54),market("SOCCER_TOTALS_2WAY",2.5,0.501),market("SOCCER_TOTALS_2WAY",2.75,0.62)];
  const handicap=[market("SOCCER_ASIAN_HANDICAP_2WAY",-0.25,0.57),market("SOCCER_ASIAN_HANDICAP_2WAY",-0.5,0.505),market("SOCCER_ASIAN_HANDICAP_2WAY",-0.75,0.61)];
  const baselines=[
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.25},
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.75},
    {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.25},
    {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.75}
  ];
  const chosen=selectMainSoccerMarkets([...totals,...handicap],baselines);
  assert.equal(chosen.find(x=>x.marketCode==="SOCCER_TOTALS_2WAY").lineValue,2.25);
  assert.equal(chosen.find(x=>x.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY").lineValue,-0.75);
  assert.ok(chosen.every(x=>baselines.some(b=>b.marketCode===x.marketCode&&b.periodCode===x.periodCode&&b.lineValue===x.lineValue)));
});

test("baseline line selection uses absolute line as deterministic probability tie-break", async () => {
  const { selectMainSoccerMarkets } = await import("../src/sportsbook-next/internal-soccer-model.js");
  const candidates=[
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.25,selections:[{fairProbability:0.6}]},
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.75,selections:[{fairProbability:0.4}]}
  ];
  const selected=selectMainSoccerMarkets(candidates,candidates.map(({marketCode,periodCode,lineValue})=>({marketCode,periodCode,lineValue})));
  assert.equal(selected[0].lineValue,2.25);
});

test("baseline selection ignores different market and period and retains a diagnostic fallback when no line matches", async () => {
  const { selectMainSoccerMarkets } = await import("../src/sportsbook-next/internal-soccer-model.js");
  const candidates=[
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.25,selections:[{fairProbability:0.55}]},
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.5,selections:[{fairProbability:0.501}]}
  ];
  const wrongScope=[
    {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:2.5},
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"HT",lineValue:2.5}
  ];
  const selected=selectMainSoccerMarkets(candidates,wrongScope);
  assert.equal(selected[0].lineValue,2.5);
  assert.equal(selected[0].selections[0].fairProbability,0.501);
});

test("baseline-constrained selection preserves internal model probabilities and odds inputs", async () => {
  const { selectMainSoccerMarkets } = await import("../src/sportsbook-next/internal-soccer-model.js");
  const modelMarket={
    marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.25,
    selections:[
      {selectionCode:"OVER",fairProbability:0.61324567},
      {selectionCode:"UNDER",fairProbability:0.38675433}
    ]
  };
  const before=structuredClone(modelMarket);
  const selected=selectMainSoccerMarkets([modelMarket],[
    {marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.25}
  ]);
  assert.deepEqual(selected[0],before);
  assert.deepEqual(modelMarket,before);
});

test("Asian Handicap model candidate is limited to the independently validated -0.75 line",async()=>{
 const {selectMainSoccerMarkets}=await import("../src/sportsbook-next/internal-soccer-model.js");
 const candidates=[
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.5,selections:[{fairProbability:0.501}]},
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.25,selections:[{fairProbability:0.57}]},
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.75,selections:[{fairProbability:0.61}]}
 ];
 const selected=selectMainSoccerMarkets(candidates,[
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.5},
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.75}
 ]);
 assert.equal(selected.length,1);
 assert.equal(selected[0].lineValue,-0.75);
 const withoutCalibratedLine=selectMainSoccerMarkets([candidates[0],candidates[1]],[
  {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.5}
 ]);
 assert.equal(withoutCalibratedLine.length,0);
});
