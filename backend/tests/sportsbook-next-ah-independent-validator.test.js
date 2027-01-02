import test from "node:test";
import assert from "node:assert/strict";
import {
 buildChronologicalAhValidation,classifyAhSettlementState,
 __asianHandicapValidator
} from "../src/sportsbook-next/asian-handicap-validator.js";

const STATES=__asianHandicapValidator.STATES;
function row(index,home,away){
 return {provider_event_id:`sr:sport_event:${index+1}`,
  scheduled_at:new Date(Date.UTC(2025,0,1,0,index)).toISOString(),
  home_score:home,away_score:away};
}
function probabilities(actual){
 const output=Object.fromEntries(STATES.map(state=>[state,state===actual?0.7:0.075]));
 return output;
}

test("independent AH validator classifies all 33 supported lines using integer quarter units",()=>{
 for(let quarter=-16;quarter<=16;quarter++){
  const line=quarter/4;
  for(let home=0;home<=10;home++)for(let away=0;away<=10;away++){
   const state=classifyAhSettlementState(home,away,line);
   assert.ok(STATES.includes(state),`line ${line}, score ${home}-${away}`);
  }
 }
 assert.equal(classifyAhSettlementState(1,1,0.25),"HALF_WIN");
 assert.equal(classifyAhSettlementState(1,1,-0.25),"HALF_LOSS");
 assert.equal(classifyAhSettlementState(2,0,-0.75),"FULL_WIN");
 assert.equal(classifyAhSettlementState(1,0,-0.75),"HALF_WIN");
 assert.equal(classifyAhSettlementState(0,0,-0.75),"FULL_LOSS");
 assert.equal(classifyAhSettlementState(0,0,0),"PUSH");
 assert.equal(classifyAhSettlementState(1,1,"0.25"),"HALF_WIN");
});

test("chronological empirical AH baseline uses only prior matches and evaluates each supported line",()=>{
 const rows=Array.from({length:40},(_,index)=>row(index,index%4===0?3:index%3===0?2:1,index%5===0?2:index%2));
 const predictions=rows.map((item,index)=>({
  eventId:item.provider_event_id,
  predictionGeneratedAt:new Date(Date.parse(item.scheduled_at)-1).toISOString(),
  trainingDataThrough:index>0?rows[index-1].scheduled_at:null,
  modelVersion:"elo-poisson-calibrated-v3",
  probabilitiesByLine:Object.fromEntries(__asianHandicapValidator.SUPPORTED_LINES.map(line=>{
   const actual=classifyAhSettlementState(item.home_score,item.away_score,line);
   return [Number(line).toFixed(2),probabilities(actual)];
  }))
 }));
 const report=buildChronologicalAhValidation(rows,predictions,{replicates:100});
 assert.equal(report.method,"independent-chronological-empirical-ah-validator-v1");
 assert.equal(report.independenceMethod,"CHRONOLOGICAL_EMPIRICAL_GOAL_MARGIN_DISTRIBUTION_V1");
 assert.equal(report.lines.length,33);
 for(const line of report.lines){
  const item=report.byLine[Number(line).toFixed(2)];
  assert.equal(item.sample,39);
  assert.equal(item.independenceMethod,report.independenceMethod);
  assert.ok(Number.isFinite(item.metrics.brierSkillScore));
  assert.ok(Number.isFinite(item.metrics.logLossSkillScore));
  assert.ok(Number.isFinite(item.calibration.ece));
  assert.ok(item.confidenceInterval.status==="computed");
  assert.equal(item.confidenceInterval.replicates,100);
 }
});

test("AH validator rejects invalid scores and ignores malformed model probability vectors",()=>{
 assert.throws(()=>classifyAhSettlementState(-1,0,0),{message:"AH_VALIDATOR_SCORE_INVALID"});
 assert.throws(()=>classifyAhSettlementState(0,0,0.1),{message:"AH_VALIDATOR_LINE_INVALID"});
 const rows=Array.from({length:3},(_,index)=>row(index,1,0));
 const predictions=rows.map((item,index)=>({eventId:item.provider_event_id,
  predictionGeneratedAt:new Date(Date.parse(item.scheduled_at)-1).toISOString(),
  trainingDataThrough:index>0?rows[index-1].scheduled_at:null,
  modelVersion:"elo-poisson-calibrated-v3",
  probabilitiesByLine:{"-0.75":{FULL_WIN:1}}}));
 const report=buildChronologicalAhValidation(rows,predictions,{lines:[-0.75],replicates:20});
 assert.equal(report.byLine["-0.75"].sample,0);
 assert.equal(report.byLine["-0.75"].confidenceInterval.status,"insufficient_sample");
});
