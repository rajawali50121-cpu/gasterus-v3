import test from "node:test";
import assert from "node:assert/strict";
import {
  createMarketRiskState,applyMarketRiskEvent,validateMarketRiskStake,
  MarketRiskAcceptingBets
} from "../src/sportsbook-next/market-risk-controls.js";

const limits={marketId:"fixture:1:AH:-0.75",marketType:"in_play",
  limitStakePerMarket:500000,limitStakePerOutcome:{home:250000,away:200000}};

test("market risk enforces per-market and per-outcome stake limits",()=>{
  const state=createMarketRiskState(limits);
  assert.deepEqual(validateMarketRiskStake(state,{outcome:"home",stake:200000}),{allowed:true,reason:null});
  assert.equal(validateMarketRiskStake(state,{outcome:"home",stake:300000}).reason,"OUTCOME_STAKE_LIMIT");
  assert.equal(validateMarketRiskStake(state,{outcome:"away",stake:600000}).reason,"MARKET_STAKE_LIMIT");
  assert.equal(validateMarketRiskStake(state,{outcome:"draw",stake:1000}).reason,"OUTCOME_LIMIT_MISSING");
});

test("timeline goal, red card, VAR and betstop suspend market risk state",()=>{
  for(const incidentType of ["GOAL","RED_CARD","VAR","BETSTOP"]){
    const state=createMarketRiskState(limits);
    const result=applyMarketRiskEvent(state,{incidentType,sourceEventKey:"timeline:"+incidentType});
    assert.equal(result.state.acceptingBets,MarketRiskAcceptingBets.SUSPENDED);
    assert.equal(result.state.betstopCount,1);
  }
});

test("goal incident remains a betstop even when event status is started",()=>{
  const state=createMarketRiskState(limits);
  const result=applyMarketRiskEvent(state,{incidentType:"GOAL",eventStatus:"started",sourceEventKey:"goal:77"});
  assert.equal(result.state.acceptingBets,"suspended");
  assert.equal(result.state.betstopCount,1);
});

test("duplicate VAR timeline event cannot create a second betstop",()=>{
  const state=createMarketRiskState(limits);
  const first=applyMarketRiskEvent(state,{incidentType:"VAR",sourceEventKey:"sr:timeline:var:44"});
  const second=applyMarketRiskEvent(first.state,{incidentType:"VAR",sourceEventKey:"sr:timeline:var:44"});
  assert.equal(first.state.betstopCount,1);
  assert.equal(second.state.betstopCount,1);
  assert.equal(second.duplicate,true);
  assert.equal(second.changed,false);
});

test("kickoff closes pre-match market while live market is suspended",()=>{
  const pre=createMarketRiskState({...limits,marketType:"pre_match"});
  const live=createMarketRiskState(limits);
  assert.equal(applyMarketRiskEvent(pre,{type:"kickoff",eventStatus:"started"}).state.acceptingBets,"closed");
  assert.equal(applyMarketRiskEvent(live,{type:"kickoff",eventStatus:"started"}).state.acceptingBets,"suspended");
});

test("live market resumes only on explicit resume and closes when event ends",()=>{
  const initial=createMarketRiskState(limits);
  const suspended=applyMarketRiskEvent(initial,{incidentType:"VAR",sourceEventKey:"var:1"}).state;
  const resumed=applyMarketRiskEvent(suspended,{type:"resume",eventStatus:"started"}).state;
  assert.equal(resumed.acceptingBets,"open");
  const ended=applyMarketRiskEvent(resumed,{eventStatus:"ended"}).state;
  assert.equal(ended.acceptingBets,"closed");
  assert.equal(ended.ended,true);
  assert.equal(validateMarketRiskStake(ended,{outcome:"home",stake:100}).reason,"MARKET_NOT_OPEN");
});

test("market risk configuration rejects non-positive or unsafe limits",()=>{
  assert.throws(()=>createMarketRiskState({...limits,limitStakePerMarket:0}),/MARKET_RISK_STATE_INVALID/);
  assert.throws(()=>createMarketRiskState({...limits,limitStakePerOutcome:{home:0}}),/MARKET_RISK_STATE_INVALID/);
});
