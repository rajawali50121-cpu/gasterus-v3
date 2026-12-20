import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRegularV1DailySchedule } from "../src/sportsbook-next/regular-v1-normalize.js";

const fetchedAt="2026-12-14T00:00:00.000Z";
test("Regular v1 projects competition and tournament names with canonical identity",()=>{
  const [event]=normalizeRegularV1DailySchedule({
    generated_at:fetchedAt,
    sport_events:[{sport_event:{id:"sr:match:1002",scheduled:"2026-12-15T12:00:00Z",status:"not_started",
      start_time_tbd:false,competitors:[],tournament:{id:"sr:tournament:8",name:"National Cup"}},
      sport_event_context:{category:{id:"sr:category:44",name:"Indonesia"}},markets:[]}]
  },"sr:sport:1","2026-12-15",fetchedAt);
  assert.equal(event.id,"sr:sport_event:1002");
  assert.equal(event.competition,"Indonesia · National Cup");
  assert.equal(event.competitionId,"sr:tournament:8");
});
test("Regular v1 falls back to category and neutral label only when provider names are absent",()=>{
  const [categoryOnly]=normalizeRegularV1DailySchedule({
    generated_at:fetchedAt,
    sport_events:[{sport_event:{id:"sr:match:1003",scheduled:"2026-12-15T12:00:00Z",status:"not_started",start_time_tbd:false,competitors:[]},
      sport_event_context:{category:{id:"sr:category:1",name:"England"}},markets:[]}]
  },"sr:sport:1","2026-12-15",fetchedAt);
  const [missing]=normalizeRegularV1DailySchedule({
    generated_at:fetchedAt,
    sport_events:[{sport_event:{id:"sr:match:1004",scheduled:"2026-12-15T12:00:00Z",status:"not_started",start_time_tbd:false,competitors:[]},markets:[]}]
  },"sr:sport:1","2026-12-15",fetchedAt);
  assert.equal(categoryOnly.competition,"England");
  assert.equal(categoryOnly.competitionId,null);
  assert.equal(missing.competition,"Kompetisi belum tersedia");
  assert.equal(missing.competitionId,null);
});
