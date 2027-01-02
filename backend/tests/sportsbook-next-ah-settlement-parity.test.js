import test from "node:test";
import assert from "node:assert/strict";
import {buildPoissonScoreMatrix,calculateAsianSettlementProbabilities} from "../src/sportsbook-next/internal-soccer-model.js";
import {evaluateSoccerMarketLeg} from "../src/sportsbook-next/settlement-rules.js";
import {settleAsianHandicap} from "../src/sportsbook-next/market-settlement.js";
const states=["FULL_WIN","HALF_WIN","PUSH","HALF_LOSS","FULL_LOSS"];
const ruleToState={WON:"FULL_WIN",HALF_WON:"HALF_WIN",PUSH:"PUSH",HALF_LOST:"HALF_LOSS",LOST:"FULL_LOSS"};
const pureToState={win:"FULL_WIN","half-win":"HALF_WIN",push:"PUSH","half-loss":"HALF_LOSS",lose:"FULL_LOSS"};
function singleState(p){const found=states.filter(key=>Math.abs(p[key]-1)<1e-12);assert.equal(found.length,1);return found[0];}
function ruleResult(outcomeCode,lineValue,homeScore,awayScore){
 return evaluateSoccerMarketLeg({
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",settlementRule:"SOCCER_ASIAN_HANDICAP_2WAY",
  outcomeCode,lineValue,result:{verified:true,isFinal:true,status:"closed",homeScore,awayScore}
 });
}
test("AH -0.75 score outcomes match independent BigInt settlement and pure payout simulator",()=>{
 for(let home=0;home<=10;home++)for(let away=0;away<=10;away++){
  const model=calculateAsianSettlementProbabilities([{home,away,p:1}],{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75});
  const homeState=singleState(model.first),awayState=singleState(model.second);
  const homeRule=ruleResult("HOME_HANDICAP","-0.75",home,away);
  const awayRule=ruleResult("AWAY_HANDICAP","0.75",home,away);
  assert.equal(homeState,ruleToState[homeRule],`home ${home}-${away}`);
  assert.equal(awayState,ruleToState[awayRule],`away ${home}-${away}`);
  const homePure=settleAsianHandicap({line:-0.75,selection:"home",odds:2,homeScore:home,awayScore:away});
  const awayPure=settleAsianHandicap({line:0.75,selection:"away",odds:2,homeScore:home,awayScore:away});
  assert.equal(homeState,pureToState[homePure.result],`pure home ${home}-${away}`);
  assert.equal(awayState,pureToState[awayPure.result],`pure away ${home}-${away}`);
 }
});
test("AH -0.75 settlement-state probabilities conserve mass and produce complementary fair probabilities",()=>{
 const matrix=buildPoissonScoreMatrix(1.45,1.15);
 const result=calculateAsianSettlementProbabilities(matrix,{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75});
 for(const side of [result.first,result.second]){
  const total=states.reduce((sum,key)=>sum+side[key],0);
  assert.ok(Math.abs(total-1)<1e-10);
  assert.ok(states.every(key=>Number.isFinite(side[key])&&side[key]>=0&&side[key]<=1));
 }
 assert.ok(Math.abs(result.first.fairProbability+result.second.fairProbability-1)<1e-8);
});

test("AH model, settlement rules and pure payout simulator agree on every supported quarter line",()=>{
 const lines=Array.from({length:33},(_,index)=>Number((-4+index*0.25).toFixed(2)));
 for(const line of lines){
  for(let home=0;home<=10;home++)for(let away=0;away<=10;away++){
   const model=calculateAsianSettlementProbabilities([{home,away,p:1}],{
    marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:line
   });
   const homeState=singleState(model.first),awayState=singleState(model.second);
   const homeRule=ruleResult("HOME_HANDICAP",String(line),home,away);
   const awayRule=ruleResult("AWAY_HANDICAP",String(-line),home,away);
   assert.equal(homeState,ruleToState[homeRule],`home AH ${line} ${home}-${away}`);
   assert.equal(awayState,ruleToState[awayRule],`away AH ${-line} ${home}-${away}`);
   const homePure=settleAsianHandicap({line,selection:"home",odds:2,homeScore:home,awayScore:away});
   const awayPure=settleAsianHandicap({line:-line,selection:"away",odds:2,homeScore:home,awayScore:away});
   assert.equal(homeState,pureToState[homePure.result],`pure home AH ${line} ${home}-${away}`);
   assert.equal(awayState,pureToState[awayPure.result],`pure away AH ${-line} ${home}-${away}`);
  }
 }
});

test("AH probability mass and complementary fair prices hold for every supported quarter line",()=>{
 const matrix=buildPoissonScoreMatrix(1.45,1.15);
 for(let index=0;index<=32;index++){
  const line=Number((-4+index*0.25).toFixed(2));
  const result=calculateAsianSettlementProbabilities(matrix,{
   marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:line
  });
  for(const side of [result.first,result.second]){
   const total=states.reduce((sum,key)=>sum+side[key],0);
   assert.ok(Math.abs(total-1)<1e-10,`probability mass line ${line}`);
   assert.ok(states.every(key=>Number.isFinite(side[key])&&side[key]>=0&&side[key]<=1),
    `valid states line ${line}`);
  }
  assert.ok(Math.abs(result.first.fairProbability+result.second.fairProbability-1)<1e-8,
   `complementary fair price line ${line}`);
 }
});


test("all supported AH quarter-lines match model, BigInt rules, and pure payout settlement",()=>{
 for(let quarter=-16;quarter<=16;quarter++){
  const line=quarter/4;
  for(let home=0;home<=10;home++)for(let away=0;away<=10;away++){
   const model=calculateAsianSettlementProbabilities([{home,away,p:1}],{
    marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:line
   });
   const homeState=singleState(model.first),awayState=singleState(model.second);
   const homeRule=ruleResult("HOME_HANDICAP",String(line),home,away);
   const awayLine=-line;
   const awayRule=ruleResult("AWAY_HANDICAP",String(awayLine),home,away);
   assert.equal(homeState,ruleToState[homeRule],`home line ${line} score ${home}-${away}`);
   assert.equal(awayState,ruleToState[awayRule],`away line ${awayLine} score ${home}-${away}`);
   const homePure=settleAsianHandicap({line,selection:"home",odds:2,homeScore:home,awayScore:away});
   const awayPure=settleAsianHandicap({line:awayLine,selection:"home",odds:2,homeScore:away,awayScore:home});
   assert.equal(homeState,pureToState[homePure.result],`pure home line ${line} score ${home}-${away}`);
   assert.equal(awayState,pureToState[awayPure.result],`pure away line ${awayLine} score ${home}-${away}`);
  }
 }
});

test("AH quarter-line model probabilities conserve all five settlement states for every supported line",()=>{
 const matrix=buildPoissonScoreMatrix(1.45,1.15);
 for(let quarter=-16;quarter<=16;quarter++){
  const line=quarter/4;
  const result=calculateAsianSettlementProbabilities(matrix,{
   marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:line
  });
  for(const side of [result.first,result.second]){
   const total=states.reduce((sum,key)=>sum+side[key],0);
   assert.ok(Math.abs(total-1)<1e-10,`line ${line} probability mass`);
   assert.ok(states.every(key=>Number.isFinite(side[key])&&side[key]>=0&&side[key]<=1));
  }
  assert.ok(Math.abs(result.first.fairProbability+result.second.fairProbability-1)<1e-8);
 }
});
