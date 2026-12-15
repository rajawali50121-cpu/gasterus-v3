import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateSoccerFairMarkets, updateEloRatings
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
  assert.equal(result.markets.length,10);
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
