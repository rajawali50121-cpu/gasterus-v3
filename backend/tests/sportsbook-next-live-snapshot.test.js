import test from "node:test";
import assert from "node:assert/strict";
import { mapInternalLiveSnapshotRow } from "../src/sportsbook-next/live-snapshot-service.js";

test("internal live snapshot exposes in-play flag, period, clock, match situation and betstop",()=>{
  const now=Date.parse("2026-12-28T10:00:00.000Z");
  const event=mapInternalLiveSnapshotRow({
    id:"sr:sport_event:991",competition:"League",home:"Home",away:"Away",
    scheduled:"2026-12-28T09:00:00Z",status:"started",match_status:"first_half",
    is_in_play:true,home_score:"1",away_score:"0",
    period_scores:[{type:"regular_period",home_score:1,away_score:0}],
    clock:'{"played":"23:00"}',clock_data:{played:"23:00"},match_situation:{status:"dangerous"},
    source_updated_at:"2026-12-28T09:59:30.000Z",betstop_active:true,
    timeline:[{eventType:"video_assistant_referee",period:"1st_half"}]
  },now);
  assert.equal(event.isInPlay,true);
  assert.equal(event.matchStatus,"first_half");
  assert.deepEqual(event.liveScore,{home:1,away:0});
  assert.equal(event.periodScores[0].type,"regular_period");
  assert.equal(event.clock,'{"played":"23:00"}');
  assert.equal(event.clockData.played,"23:00");
  assert.equal(event.matchSituation.status,"dangerous");
  assert.equal(event.betstopActive,true);
  assert.equal(event.timeline[0].eventType,"video_assistant_referee");
  assert.equal(event.stale,false);
});

test("internal live snapshot fails closed when in-play flag or source timestamp is absent",()=>{
  const event=mapInternalLiveSnapshotRow({id:"event",status:"ended",is_in_play:false},Date.now());
  assert.equal(event.isInPlay,false);
  assert.equal(event.stale,true);
  assert.deepEqual(event.periodScores,[]);
});
