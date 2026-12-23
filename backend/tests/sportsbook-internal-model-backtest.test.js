import test from "node:test";
import assert from "node:assert/strict";
import { buildWalkForwardSoccerBacktest } from "../src/sportsbook-next/internal-model-backtest.js";

function row(index,homeScore,awayScore){
  return {
    provider_event_id:`sr:sport_event:${100000+index}`,
    scheduled_at:new Date(Date.UTC(2025,0,1,0,index)).toISOString(),
    event_status:"closed",verified:true,home_score:homeScore,away_score:awayScore,
    provider_payload:{sport_event:{competitors:[
      {id:"sr:competitor:1",name:"Home FC",qualifier:"home"},
      {id:"sr:competitor:2",name:"Away FC",qualifier:"away"}
    ]}}
  };
}

test("walk-forward backtest uses only prior team history and emits OOS metrics",()=>{
  const rows=Array.from({length:40},(_,i)=>row(i,i%3===0?2:1,i%3===1?2:0));
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  assert.equal(result.sample.validRows,40);
  assert.equal(result.sample.trainingRows,28);
  assert.equal(result.sample.oosRows,12);
  assert.ok(result.sample.oosPredictions>0);
  assert.ok(Number.isFinite(result.metrics.oneXTwo.brier));
  assert.ok(Number.isFinite(result.metrics.oneXTwo.logLoss));
  assert.ok(Number.isFinite(result.metrics.overUnder25.brier));
  assert.ok(Number.isFinite(result.metrics.overUnder25.logLoss));
  assert.ok(Number.isFinite(result.calibration.oneXTwo.ece));
});

test("walk-forward backtest sorts by scheduled time then event id",()=>{
  const rows=[row(3,1,0),row(1,0,0),row(2,2,1),row(4,1,1),row(5,2,0),row(6,0,1),row(7,1,0),row(8,0,0),row(9,2,2),row(10,1,0)];
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.5});
  assert.equal(result.oosWindow.start,rows.slice().sort((a,b)=>Date.parse(a.scheduled_at)-Date.parse(b.scheduled_at))[5].scheduled_at);
});

test("walk-forward backtest rejects invalid competitor identities without throwing",()=>{
  const rows=[row(1,1,0),{...row(2,0,0),provider_payload:{sport_event:{competitors:[]}}},row(3,2,1),row(4,1,0),row(5,0,0),row(6,2,0),row(7,1,1),row(8,0,1),row(9,2,2),row(10,1,0)];
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.5});
  assert.equal(result.sample.invalidRows,1);
});
