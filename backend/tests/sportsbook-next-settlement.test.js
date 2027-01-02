import test from "node:test";
import assert from "node:assert/strict";
import { settleAsianHandicap, settleOverUnder } from "../src/sportsbook-next/market-settlement.js";

const odds=1.91;
const cases=[
  ["AH full win",-1,"home",2,0,"win",1.91],
  ["AH push",-1,"home",1,0,"push",1],
  ["AH full loss",-1,"home",0,0,"lose",0],
  ["AH quarter half-win",-0.75,"home",1,0,"half-win",1.455],
  ["AH quarter half-loss",-0.25,"home",0,0,"half-loss",0.5],
  ["AH quarter positive half-win",0.25,"home",0,0,"half-win",1.455],
  ["AH split quarter full win",-0.75,"home",2,0,"win",1.91],
  ["AH void",-0.75,"home",0,0,"void",1]
];
for(const [name,line,selection,homeScore,awayScore,result,multiplier] of cases) {
  test(name,()=>{
    const actual=settleAsianHandicap({line,selection,odds,homeScore,awayScore,voided:name==="AH void"});
    assert.equal(actual.result,result);
    assert.equal(actual.payoutMultiplier,multiplier);
  });
}
const totals=[
  ["OU over 2.25 at 2 goals is half-loss",2.25,"over",2,0,"half-loss",0.5],
  ["OU over 2.5 at 2 goals is loss",2.5,"over",2,0,"lose",0],
  ["OU under 2.25 at 2 goals is half-win",2.25,"under",2,0,"half-win",1.455],
  ["OU over 2.75 at 3 goals is half-win",2.75,"over",2,1,"half-win",1.455],
  ["OU under 2.75 at 3 goals is half-loss",2.75,"under",2,1,"half-loss",0.5],
  ["OU over 2.5 at 3 goals is win",2.5,"over",2,1,"win",1.91],
  ["OU under 2.5 at 2 goals is win",2.5,"under",1,1,"win",1.91],
  ["OU void",2.25,"over",0,0,"void",1]
];
for(const [name,line,selection,homeScore,awayScore,result,multiplier] of totals) {
  test(name,()=>{
    const actual=settleOverUnder({line,selection,odds,homeScore,awayScore,voided:name==="OU void"});
    assert.equal(actual.result,result);
    assert.equal(actual.payoutMultiplier,multiplier);
  });
}
test("OU 2.25 and 2.5 produce different results at 2-0",()=>{
  assert.equal(settleOverUnder({line:2.25,selection:"over",odds,homeScore:2,awayScore:0}).result,"half-loss");
  assert.equal(settleOverUnder({line:2.5,selection:"over",odds,homeScore:2,awayScore:0}).result,"lose");
});
test("settlement rejects invalid lines, scores, odds and selection",()=>{
  assert.throws(()=>settleAsianHandicap({line:0.3,selection:"home",odds,homeScore:1,awayScore:0}),/SETTLEMENT_LINE_INVALID/);
  assert.throws(()=>settleOverUnder({line:20.25,selection:"over",odds,homeScore:1,awayScore:0}),/SETTLEMENT_LINE_INVALID/);
  assert.throws(()=>settleAsianHandicap({line:0.25,selection:"home",odds,homeScore:-1,awayScore:0}),/SETTLEMENT_FINAL_SCORE_INVALID/);
  assert.throws(()=>settleOverUnder({line:2.5,selection:"draw",odds,homeScore:1,awayScore:0}),/SETTLEMENT_SELECTION_INVALID/);
  assert.throws(()=>settleOverUnder({line:2.5,selection:"over",odds:1,homeScore:1,awayScore:0}),/SETTLEMENT_ODDS_INVALID/);
});
