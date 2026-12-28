import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadRegularV1Config } from "../src/sportsbook-next/regular-v1-config.js";
import { SportradarClient, summarizeRegularV1MarketCoverage, summarizeRegularV1MarketProbe, summarizeRegularV1DailyScheduleMarketCoverage } from "../src/sportsbook-next/sportradar-client.js";
import {
  buildRegularV1AggregateSnapshot,
  normalizeRegularV1DailySchedule,
  normalizeRegularV1SportEventMarkets
} from "../src/sportsbook-next/regular-v1-normalize.js";
import { splitAsianHandicapLine } from "../src/sportsbook-next/asian-handicap.js";
import { getRegularV1QuotaUsage } from "../src/sportsbook-next/regular-v1-quota.js";
import { persistRegularV1Snapshot, persistRegularV1PartialSnapshot } from "../src/sportsbook-next/regular-v1-repository.js";
import {
  shouldRefreshRegularV1Date,
  regularV1FailureBackoffMs,
  recordRegularV1Failure,
  isRegularV1DateCacheReady
} from "../src/sportsbook-next/regular-v1-worker.js";

const enabledEnv = {
  SPORTRADAR_API_KEY: "test-key",
  SPORTRADAR_ACCESS_LEVEL: "trial",
  SPORTRADAR_REGULAR_ENABLED: "true",
  SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED: "true",
  SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS: "1000",
  SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE: "0",
  SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE: "0",
  SPORTRADAR_REGULAR_INITIAL_WORKER_30_DAY_USAGE: "0",
};

const payload = {
  generated_at: "2026-12-11T02:31:15+00:00",
  sport_events: [{
    sport_event: {
      id: "sr:match:77367786",
      scheduled: "2026-12-12T12:00:00+00:00",
      status: "not_started",
      start_time_tbd: false,
      competitors: [
        { id:"sr:competitor:1", name:"Home", qualifier:"home" },
        { id:"sr:competitor:2", name:"Away", qualifier:"away" }
      ],
      tournament: { id:"sr:tournament:1", name:"League" }
    },
    markets: [{
      odds_type_id:102,
      name:"1x2_half_time",
      last_updated:null,
      books:[{
        id:"sr:book:6",
        name:"Book",
        outcomes:[
          { odds_field_id:3, type:"home", odds:"2.950" },
          { odds_field_id:4, type:"draw", odds:"2.140" },
          { odds_field_id:5, type:"away", odds:"3.500" }
        ]
      }]
    }]
  }]
};

test("Regular v1 stays disabled unless explicitly enabled", () => {
  assert.deepEqual(loadRegularV1Config({ SPORTRADAR_API_KEY:"test-key" }), { enabled:false });
});

test("Regular v1 Trial config isolates its feed quota and preserves safety headroom", () => {
  const config = loadRegularV1Config(enabledEnv);
  assert.equal(config.enabled,true);
  assert.equal(config.regularBaseUrl,"https://api.sportradar.com/oddscomparison-rowt1/en/eu");
  assert.equal(config.pageSize,99);
  assert.equal(loadRegularV1Config({ ...enabledEnv, SPORTRADAR_REGULAR_PAGE_SIZE:"100" }).pageSize,99);
  assert.equal(config.maxPagesPerDate,12);
  assert.equal(config.providerQuotaPer30Days,1000);
  assert.equal(config.internalMaxCallsPer30Days,800);
  assert.equal(config.providerRemainingAtBaseline,1000);
  assert.equal(config.initialManagedCallsUsed30Days,0);
  assert.equal(config.initialWorkerCallsUsed30Days,0);
  assert.equal(config.managedBudgetPer30Days,800);
  assert.equal(config.workerCallsLimitPer30Days,480);
  assert.equal(config.headroomCallsPer30Days,320);
  assert.equal(config.minimumWorkerCalls30Days,480);
  assert.equal(config.pollIntervalMs,72*60*60*1000);
});

test("Regular v1 one-shot mode is isolated to one UTC date and capped at ten calls", () => {
  const config = loadRegularV1Config({
    ...enabledEnv,
    SPORTRADAR_REGULAR_ENABLED:"false",
    SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED:"true",
    SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE:"12",
    SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE:"48"
  });
  assert.equal(config.enabled,true);
  assert.equal(config.oneShot,true);
  assert.equal(config.daysAhead,0);
  assert.equal(config.maxPagesPerDate,10);
  assert.equal(config.maxCallsPerCycle,10);
});

test("Regular v1 refuses an unconfirmed or underfunded quota baseline", () => {
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv, SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED:"false"
  }), /baseline is unconfirmed/);
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv, SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"641"
  }), /rolling budget is insufficient/);
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv,
    SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS:"500",
    SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"100"
  }), /rolling budget is insufficient/);
});

test("Regular v1 rejects baselines that consume the protected 160-call headroom", () => {
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv,
    SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"300",
    SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS:"1000",
    SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE:"100"
  }), /rolling budget is insufficient/);
  const valid = loadRegularV1Config({
    ...enabledEnv,
    SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"300",
    SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS:"1000",
    SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE:"100",
    SPORTRADAR_REGULAR_INITIAL_WORKER_30_DAY_USAGE:"100"
  });
  assert.equal(valid.minimumWorkerCalls30Days,380);
  assert.equal(valid.headroomCallsPer30Days,220);
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv,
    SPORTRADAR_REGULAR_INITIAL_MANAGED_30_DAY_USAGE:"0",
    SPORTRADAR_REGULAR_INITIAL_WORKER_30_DAY_USAGE:"1"
  }), /initial managed or worker usage/);
});

test("Regular v1 config cannot exceed its daily cadence, horizon, page, or cycle ceilings", () => {
  for (const [name, value] of [
    ["SPORTRADAR_REGULAR_POLL_MINUTES","720"],
    ["SPORTRADAR_REGULAR_POLL_MINUTES","60"],
    ["SPORTRADAR_REGULAR_DAYS_AHEAD","2"],
    ["SPORTRADAR_REGULAR_PAGE_SIZE","101"],
    ["SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE","13"],
    ["SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE","49"],
    ["SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE","47"],
  ]) {
    assert.throws(
      () => loadRegularV1Config({ ...enabledEnv, [name]:value }),
      new RegExp(name)
    );
  }
});

test("Regular v1 aggregate only accepts persisted, complete, fresh date caches", () => {
  const now=Date.parse("2026-12-13T12:00:00.000Z");
  const date="2026-12-13";
  const cache={
    date,fetchedAt:new Date(now-60*60*1000).toISOString(),
    complete:true,persisted:true,pagination:{complete:true},events:[]
  };
  assert.equal(isRegularV1DateCacheReady(cache,date,now),true);
  assert.equal(isRegularV1DateCacheReady(null,date,now),false);
  assert.equal(isRegularV1DateCacheReady({...cache,persisted:false},date,now),false);
  assert.equal(isRegularV1DateCacheReady({...cache,pagination:{complete:false}},date,now),false);
  assert.equal(isRegularV1DateCacheReady({...cache,date:"2026-12-14"},date,now),false);
  assert.equal(isRegularV1DateCacheReady({
    ...cache,fetchedAt:new Date(now-79*60*60*1000).toISOString()
  },date,now),false);
});

test("Regular v1 persists per-date exponential failure backoff across a worker restart", async () => {
  const now=Date.parse("2026-12-11T12:00:00.000Z");
  const hour=60*60*1000;
  const pollInterval=72*hour;
  const values=new Map();
  const redisBeforeRestart={
    async get(key){return values.get(key) ?? null;},
    async set(key,value){values.set(key,String(value));return "OK";}
  };
  assert.equal(regularV1FailureBackoffMs(1),hour);
  assert.equal(regularV1FailureBackoffMs(2),2*hour);
  assert.equal(regularV1FailureBackoffMs(3),4*hour);
  assert.equal(regularV1FailureBackoffMs(8),72*hour);
  assert.equal(regularV1FailureBackoffMs(12),72*hour);

  const date="2026-12-11";
  values.set("sportsbook:regular-v1:failure-state:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v2:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v3:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v4:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v5:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v6:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v7:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v8:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  values.set("sportsbook:regular-v1:failure-state:v9:"+date,JSON.stringify({
    consecutiveFailures:12,nextEligibleAt:now+72*hour
  }));
  assert.equal(await shouldRefreshRegularV1Date(
    0,now,0,0,pollInterval,date,redisBeforeRestart
  ),true,"old failure-state key version must not block the patched worker");
  const first=await recordRegularV1Failure(redisBeforeRestart,date,{code:"FIRST_FAILURE"},now);
  assert.ok(values.has("sportsbook:regular-v1:failure-state:v10:"+date));
  assert.equal(first.consecutiveFailures,1);
  assert.equal(first.nextEligibleAt,now+hour);
  const second=await recordRegularV1Failure(redisBeforeRestart,date,{code:"SECOND_FAILURE"},now+hour);
  assert.equal(second.consecutiveFailures,2);
  assert.equal(second.nextEligibleAt,now+hour+2*hour);

  // A new Redis client represents the restarted worker reading the same persisted key.
  const redisAfterRestart={
    async get(key){return values.get(key) ?? null;},
    async set(key,value){values.set(key,String(value));return "OK";}
  };
  let providerCalls=0;
  const blocked=await shouldRefreshRegularV1Date(
    0,now+2*hour,0,now+hour,pollInterval,date,redisAfterRestart
  );
  if(blocked) providerCalls+=1;
  assert.equal(blocked,false);
  assert.equal(providerCalls,0);

  const eligible=await shouldRefreshRegularV1Date(
    0,second.nextEligibleAt,0,now+hour,pollInterval,date,redisAfterRestart
  );
  assert.equal(eligible,true);

  const emptyRedis={async get(){return null;}};
  for(let offset=0;offset<=3;offset+=1) {
    assert.equal(await shouldRefreshRegularV1Date(offset,now,0,0,pollInterval,date,emptyRedis),true);
    assert.equal(await shouldRefreshRegularV1Date(offset,now,now-1,now-1,pollInterval,date,emptyRedis),false);
    assert.equal(await shouldRefreshRegularV1Date(offset,now,now-pollInterval,0,pollInterval,date,emptyRedis),true);
    assert.equal(await shouldRefreshRegularV1Date(offset,now,now-pollInterval+1,0,pollInterval,date,emptyRedis),false);
  }
});

test("Regular v1 aggregate publication requires all four complete, fresh UTC dates", () => {
  const now=Date.parse("2026-12-11T12:00:00.000Z");
  const dates=Array.from({length:4},(_,offset)=>
    new Date(now+offset*24*60*60*1000).toISOString().slice(0,10));
  const caches=dates.map(date=>({
    date,fetchedAt:new Date(now).toISOString(),complete:true,persisted:true,
    pagination:{complete:true,pages:1},events:[]
  }));
  const snapshot=buildRegularV1AggregateSnapshot({
    sportId:"sr:sport:1",daysAhead:3,caches,now
  });
  assert.equal(snapshot.complete,true);
  assert.deepEqual(snapshot.dates,dates);
  assert.deepEqual(snapshot.pendingDates,[]);
  assert.throws(
    ()=>buildRegularV1AggregateSnapshot({sportId:"sr:sport:1",daysAhead:3,caches:caches.slice(1),now}),
    /SPORTRADAR_REGULAR_V1_AGGREGATE_INCOMPLETE/
  );
  assert.throws(
    ()=>buildRegularV1AggregateSnapshot({
      sportId:"sr:sport:1",daysAhead:3,
      caches:caches.map((cache,index)=>index===2?{...cache,pagination:{complete:false}}:cache),now
    }),
    /SPORTRADAR_REGULAR_V1_DATE_CACHE_INVALID/
  );
  assert.throws(
    ()=>buildRegularV1AggregateSnapshot({
      sportId:"sr:sport:1",daysAhead:3,
      caches:caches.map((cache,index)=>index===2?{...cache,persisted:false}:cache),now
    }),
    /SPORTRADAR_REGULAR_V1_DATE_CACHE_INVALID/
  );
  assert.throws(
    ()=>buildRegularV1AggregateSnapshot({
      sportId:"sr:sport:1",daysAhead:3,
      caches:caches.map((cache,index)=>index===1?{...cache,fetchedAt:new Date(now-79*60*60*1000).toISOString()}:cache),now
    }),
    /SPORTRADAR_REGULAR_V1_DATE_CACHE_INVALID/
  );
});

test("Regular v1 aggregate supports exactly one complete fresh date for one-shot mode", () => {
  const now=Date.parse("2026-12-26T12:00:00.000Z");
  const date="2026-12-26";
  const cache={
    date,fetchedAt:new Date(now).toISOString(),complete:true,persisted:true,
    pagination:{complete:true,pages:1},events:[]
  };
  const snapshot=buildRegularV1AggregateSnapshot({
    sportId:"sr:sport:1",daysAhead:0,caches:[cache],now
  });
  assert.equal(snapshot.complete,true);
  assert.deepEqual(snapshot.dates,[date]);
  assert.deepEqual(snapshot.pendingDates,[]);
  assert.throws(
    ()=>buildRegularV1AggregateSnapshot({sportId:"sr:sport:1",daysAhead:0,caches:[],now}),
    /SPORTRADAR_REGULAR_V1_AGGREGATE_INCOMPLETE/
  );
});

test("Regular v1 Daily Sport Schedule accepts documented direct sport_events entries", () => {
  const directPayload = {
    generated_at: payload.generated_at,
    sport_events: payload.sport_events.map(({ sport_event, markets }) => ({
      ...sport_event,
      markets
    }))
  };
  const events = normalizeRegularV1DailySchedule(
    directPayload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  assert.equal(events.length,1);
  assert.equal(events[0].id,"sr:sport_event:77367786");
  assert.equal(events[0].home,"Home");
  assert.equal(events[0].away,"Away");
  assert.equal(events[0].markets[0].books[0].outcomes.length,3);
});

test("Regular v1 canonicalizes legacy event IDs to the Soccer v4 SR event ID", () => {
  const events = normalizeRegularV1DailySchedule(
    payload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  assert.equal(events.length,1);
  assert.equal(events[0].id,"sr:sport_event:77367786");
  assert.equal(events[0].home,"Home");
  assert.equal(events[0].away,"Away");
  assert.equal(events[0].markets[0].id,"102");
  assert.equal(events[0].markets[0].key,"regular-v1:102|1x2_half_time");
  assert.equal(events[0].markets[0].periodCode,"HT");
  assert.equal(events[0].markets[0].books[0].outcomes.length,3);
  assert.equal(events[0].markets[0].providerGeneratedAt,"2026-12-11T02:31:15.000Z");
  assert.equal(events[0].markets[0].responseGeneratedAt,"2026-12-11T02:31:15.000Z");
});

test("Regular v1 never replaces provider timestamps with local receipt time", () => {
  const events = normalizeRegularV1DailySchedule(
    payload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const market = events[0].markets[0];
  assert.equal(market.lastUpdated,null);
  assert.equal(market.providerGeneratedAt,"2026-12-11T02:31:15.000Z");
  assert.equal(market.responseGeneratedAt,"2026-12-11T02:31:15.000Z");
  assert.notEqual(market.providerGeneratedAt,"2026-12-11T02:31:20.000Z");
});

test("Regular v1 rejects guessed roots and incomplete 1X2 bookmaker sets", () => {
  assert.throws(() => normalizeRegularV1DailySchedule(
    { events:payload.sport_events },"sr:sport:1","2026-12-12"
  ));
  const incomplete = structuredClone(payload);
  incomplete.sport_events[0].markets[0].books[0].outcomes.pop();
  assert.equal(normalizeRegularV1DailySchedule(
    incomplete,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);
});

test("Regular v1 ignores provider-declared removed markets and outcomes", () => {
  const removedMarket=structuredClone(payload);
  removedMarket.sport_events[0].markets[0].removed=true;
  assert.equal(normalizeRegularV1DailySchedule(
    removedMarket,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);

  const removedOutcome=structuredClone(payload);
  removedOutcome.sport_events[0].markets[0].books[0].outcomes[0].removed=true;
  assert.equal(normalizeRegularV1DailySchedule(
    removedOutcome,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);
});

test("Regular v1 maps and persists Over/Under lines above four goals",async()=>{
  const source=structuredClone(payload);
  source.sport_events[0].markets=[{
    odds_type_id:3,name:"total",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:31,type:"over",total:"4.5",odds:"2.10"},
        {odds_field_id:32,type:"under",total:"4.5",odds:"1.70"}
      ]
    }]
  }];
  const events=normalizeRegularV1DailySchedule(
    source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  assert.equal(events[0].markets[0].lineValue,4.5);
  const statements=[];
  const transaction=async callback=>callback({
    query:async(sql,params)=>{statements.push({sql:String(sql),params});return {rows:[],rowCount:1};}
  });
  const result=await persistRegularV1PartialSnapshot(events,"2026-12-11T02:31:20.000Z",{transaction});
  assert.deepEqual(result,{events:1,markets:1,prices:2});
  const marketInsert=statements.find(item=>item.sql.includes("INSERT INTO sportsbook_v2_markets"));
  assert.equal(JSON.parse(marketInsert.params[0])[0].provider_market_key,
    "regular-v1:3|total|total=4.5");
});

test("Regular v1 preserves quarter Over/Under lines and rejects non-quarter values",()=>{
  for(const line of ["2.25","2.75","19.75","20"]) {
    const source=structuredClone(payload);
    source.sport_events[0].markets=[{
      odds_type_id:3,name:"total",books:[{
        id:"sr:book:6",name:"Book",outcomes:[
          {odds_field_id:51,type:"over",total:line,odds:"1.91"},
          {odds_field_id:52,type:"under",total:line,odds:"1.91"}
        ]
      }]
    }];
    const event=normalizeRegularV1DailySchedule(
      source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
    )[0];
    assert.equal(event.markets.length,1);
    assert.equal(event.markets[0].lineValue,Number(line));
  }
  const invalid=structuredClone(payload);
  invalid.sport_events[0].markets=[{
    odds_type_id:3,name:"total",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:53,type:"over",total:"2.3",odds:"1.91"},
        {odds_field_id:54,type:"under",total:"2.3",odds:"1.91"}
      ]
    }]
  }];
  assert.equal(normalizeRegularV1DailySchedule(
    invalid,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);
});

test("Regular v1 maps documented Correct Score and HT/FT markets with strict outcome validation",()=>{
  const correctScore=structuredClone(payload);
  correctScore.sport_events[0].markets=[{
    odds_type_id:106,name:"correct_score",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:"-2",type:"others",odds:"151.000"},
        {odds_field_id:20,type:"1-0",odds:"15.000"},
        {odds_field_id:21,type:"2-1",odds:"14.000"}
      ]
    }]
  }];
  const scoreMarket=normalizeRegularV1DailySchedule(
    correctScore,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets[0];
  assert.equal(scoreMarket.marketCode,"SOCCER_CORRECT_SCORE");
  assert.deepEqual(scoreMarket.books[0].outcomes.map(x=>x.type),["others","1-0","2-1"]);
  assert.equal(scoreMarket.books[0].outcomes[0].fieldId,"-2");

  const htft=structuredClone(payload);
  htft.sport_events[0].markets=[{
    odds_type_id:107,name:"ht_ft",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        ...["1/1","x/1","2/1","1/x","x/x","2/x","1/2","x/2","2/2"]
          .map((type,index)=>({odds_field_id:11+index,type,odds:"4.50"}))
      ]
    }]
  }];
  const htftMarket=normalizeRegularV1DailySchedule(
    htft,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets[0];
  assert.equal(htftMarket.marketCode,"SOCCER_HALF_TIME_FULL_TIME");
  assert.equal(htftMarket.books[0].outcomes.length,9);

  const duplicate=structuredClone(correctScore);
  duplicate.sport_events[0].markets[0].books[0].outcomes.push(
    {odds_field_id:22,type:"1-0",odds:"16.00"}
  );
  assert.equal(normalizeRegularV1DailySchedule(
    duplicate,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);

  const malformed=structuredClone(htft);
  malformed.sport_events[0].markets[0].books[0].outcomes[0].type="1/3";
  assert.equal(normalizeRegularV1DailySchedule(
    malformed,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets[0].books[0].outcomes.length,8);
});

test("Regular v1 leaves BTTS and Double Chance unmapped without verified outcome schema",()=>{
  for(const [id,name] of [[103,"both_teams_to_score"],[109,"double_chance"]]){
    const source=structuredClone(payload);
    source.sport_events[0].markets=[{
      odds_type_id:id,name,books:[{
        id:"sr:book:6",name:"Book",outcomes:[
          {odds_field_id:1,type:"yes",odds:"1.91"},
          {odds_field_id:2,type:"no",odds:"1.91"}
        ]
      }]
    }];
    assert.equal(normalizeRegularV1DailySchedule(
      source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
    )[0].markets.length,0);
  }
});

test("Regular v1 odds-comparison markets are explicitly pre-match and never marked in-play",()=>{
  const event=normalizeRegularV1DailySchedule(
    structuredClone(payload),"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  for(const market of event.markets){
    assert.equal(market.live,false);
    assert.equal(market.isInPlay,false);
  }
});

test("Regular v1 maps competition ID and display label from season context",()=>{
  const source=structuredClone(payload);
  delete source.sport_events[0].sport_event.tournament;
  source.sport_events[0].sport_event.sport_event_context={
    season:{
      id:"sr:season:123",name:"Premier League 26/27",
      competition_id:"sr:competition:17"
    },
    category:{id:"sr:category:1",name:"England"}
  };
  const event=normalizeRegularV1DailySchedule(
    source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(event.competitionId,"sr:competition:17");
  assert.equal(event.competition,"England · Premier League 26/27");
});

test("Asian Handicap quarter lines preserve exact values and split into equal half-stake legs",()=>{
  assert.deepEqual(splitAsianHandicapLine(0.25),[0,0.5]);
  assert.deepEqual(splitAsianHandicapLine(0.75),[0.5,1]);
  assert.deepEqual(splitAsianHandicapLine(-0.75),[-1,-0.5]);
  assert.deepEqual(splitAsianHandicapLine(4),[4]);
  assert.equal(splitAsianHandicapLine(4.25),null);
  assert.equal(splitAsianHandicapLine(0.3),null);

  const source=structuredClone(payload);
  source.sport_events[0].markets=[{
    odds_type_id:5,name:"handicap",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:41,type:"home",handicap:"0.75",odds:"1.91"},
        {odds_field_id:42,type:"away",handicap:"-0.75",odds:"1.91"}
      ]
    }]
  }];
  const event=normalizeRegularV1DailySchedule(
    source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(event.markets.length,1);
  assert.equal(event.markets[0].lineValue,0.75);
  assert.deepEqual(event.markets[0].lineParts,[0.5,1]);
});

test("Regular v1 maps both documented market 5 names to canonical Asian Handicap", () => {
  const source=structuredClone(payload);
  source.sport_events[0].markets=[{
    odds_type_id:5,name:"handicap",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:21,type:"home",handicap:"0.5",odds:"1.91"},
        {odds_field_id:22,type:"away",handicap:"-0.5",odds:"1.91"}
      ]
    }]
  }];
  const event=normalizeRegularV1DailySchedule(
    source,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(event.markets.length,1);
  assert.equal(event.markets[0].marketCode,"SOCCER_ASIAN_HANDICAP_2WAY");
  assert.equal(event.markets[0].name,"asian_handicap");
  assert.equal(event.markets[0].key,"regular-v1:5|asian_handicap|handicap=0.5");
});

test("Regular v1 rejects missing outcome identities and non-decimal market lines", () => {
  const missingFieldId=structuredClone(payload);
  missingFieldId.sport_events[0].markets[0].books[0].outcomes[0].odds_field_id=null;
  assert.equal(normalizeRegularV1DailySchedule(
    missingFieldId,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);

  const malformedTotal=structuredClone(payload);
  malformedTotal.sport_events[0].markets=[{
    odds_type_id:3,name:"total",books:[{
      id:"sr:book:6",name:"Book",outcomes:[
        {odds_field_id:11,type:"over",total:true,odds:"1.90"},
        {odds_field_id:12,type:"under",total:true,odds:"1.90"}
      ]
    }]
  }];
  assert.equal(normalizeRegularV1DailySchedule(
    malformedTotal,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);

  const malformedOdds=structuredClone(payload);
  malformedOdds.sport_events[0].markets[0].books[0].outcomes[0].odds="0x10";
  assert.equal(normalizeRegularV1DailySchedule(
    malformedOdds,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0].markets.length,0);

  const malformedOpeningOdds=structuredClone(payload);
  malformedOpeningOdds.sport_events[0].markets[0].books[0].outcomes[0].opening_odds="0.5";
  const normalized=normalizeRegularV1DailySchedule(
    malformedOpeningOdds,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(normalized.markets[0].books[0].outcomes[0].openingOddsDecimal,null);
});

test("Regular v1 event markets client uses the documented markets.json endpoint", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requestedUrl="";
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      requestedUrl=String(url);
      return {
        ok:true,status:200,headers:{get:()=>null},
        json:async()=>({
          sport_event:payload.sport_events[0].sport_event,
          markets:payload.sport_events[0].markets,
          generated_at:payload.generated_at
        })
      };
    }
  });
  const result=await client.getRegularSportEventMarkets("sr:sport_event:77367786");
  assert.equal(requestedUrl,
    "https://api.sportradar.com/oddscomparison-rowt1/en/eu/sport_events/sr:match:77367786/markets.json");
  const event=normalizeRegularV1SportEventMarkets(result.body,"2026-12-11T02:31:20.000Z");
  assert.equal(event.id,"sr:sport_event:77367786");
});

test("Regular v1 schedule client uses the official sport/date schedule.json endpoint", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requestedUrl="";
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      requestedUrl=String(url);
      return {
        ok:true,status:200,headers:{get:()=>null},
        json:async()=>({sport_events:[],generated_at:"2026-12-11T00:00:00Z"})
      };
    }
  });
  const result=await client.getAllRegularDailySchedule("sr:sport:1","2026-12-11");
  assert.equal(result.pagination.complete,true);
  assert.equal(requestedUrl,
    "https://api.sportradar.com/oddscomparison-rowt1/en/eu/sports/sr:sport:1/2026-12-11/schedule.json?start=0&limit=99");
});

test("Regular v1 does not retry HTTP 429 and applies the shared provider cooldown once", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requests=0,beforeRequests=0,cooldowns=0;
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{beforeRequests+=1;},
    onRateLimit:async()=>{cooldowns+=1;},
    fetchImpl:async()=>{
      requests+=1;
      return {
        ok:false,status:429,
        headers:{get:name=>name==="retry-after"?"30":null},
        json:async()=>({message:"rate limited"})
      };
    }
  });
  await assert.rejects(
    client.getRegularDailySchedule("sr:sport:1","2026-12-11"),
    error=>error.code==="SPORTRADAR_RATE_LIMITED"
  );
  assert.deepEqual({requests,beforeRequests,cooldowns},{requests:1,beforeRequests:1,cooldowns:1});
});

test("Regular v1 request timeout aborts the provider request without retry", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requests=0;
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:5
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async(_url,{signal})=>{
      requests+=1;
      return new Promise((_resolve,reject)=>{
        signal.addEventListener("abort",()=>reject(Object.assign(new Error("aborted"),{name:"AbortError"})),{once:true});
      });
    }
  });
  await assert.rejects(
    client.getRegularDailySchedule("sr:sport:1","2026-12-11"),
    error=>error.name==="AbortError"
  );
  assert.equal(requests,1);
});

test("Regular v1 in-flight HTTP requests abort immediately when the worker shutdown signal fires", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const controller=new AbortController();
  let requestStarted=false;
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:15_000
  },{ requireQuota: false,
    signal:controller.signal,
    beforeRequest:async()=>{},
    fetchImpl:async(_url,{signal})=>{
      requestStarted=true;
      return new Promise((_resolve,reject)=>{
        signal.addEventListener("abort",()=>reject(Object.assign(new Error("aborted"),{name:"AbortError"})),{once:true});
      });
    }
  });
  const request=client.getRegularDailySchedule("sr:sport:1","2026-12-11");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requestStarted,true);
  controller.abort();
  await assert.rejects(request,error=>error.name==="AbortError");
});

test("Regular v1 quota status reads authoritative PostgreSQL usage for all three budgets", async () => {
  const values = {
    "sportradar:regular-v1:provider": { bootstrapped:true,usedCalls:220,remaining:780,quotaLimit:1000 },
    "sportradar:regular-v1:managed": { bootstrapped:true,usedCalls:30,routineRemaining:610,quotaLimit:800 },
    "sportradar:regular-v1:worker": { bootstrapped:true,usedCalls:20,routineRemaining:460,quotaLimit:480 }
  };
  const ledger = { getUsage: async ({accountKey}) => values[accountKey] };
  const usage = await getRegularV1QuotaUsage(ledger);
  assert.deepEqual(usage,{
    bootstrapped:true,
    used:220,remaining:780,limit:1000,
    managedUsed:30,managedRemaining:610,managedLimit:800,
    workerUsed:20,workerRemaining:460,workerLimit:480
  });
});

test("Regular v1 persistence deactivates only namespaced rows", async () => {
  const events=normalizeRegularV1DailySchedule(
    payload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const statements=[];
  const transaction=async callback=>callback({
    query:async(sql,params)=> {
      statements.push({sql:String(sql),params});
      if (String(sql).includes("to_regprocedure")) return {rows:[{ht_available:true,ft_available:true}],rowCount:1};
      return {rows:[],rowCount:1};
    }
  });
  const result=await persistRegularV1Snapshot(events,"2026-12-11T02:31:20.000Z",{
    complete:true,
    scopes:[{sportId:"sr:sport:1",date:"2026-12-12",ids:[events[0].id]}],
    transaction
  });
  assert.deepEqual(result,{events:1,markets:1,prices:3});
  const marketDeactivation=statements.find(item=>item.sql.includes("UPDATE sportsbook_v2_markets SET is_active=FALSE"));
  const priceDeactivation=statements.find(item=>item.sql.includes("UPDATE sportsbook_v2_prices SET is_active=FALSE"));
  assert.match(marketDeactivation.sql,/provider_market_key LIKE 'regular-v1:%'/);
  assert.match(priceDeactivation.sql,/provider_market_key LIKE 'regular-v1:%'/);
  assert.ok(statements.some(item=>item.sql.includes("INSERT INTO sportsbook_v2_markets")));
  assert.ok(statements.some(item=>item.sql.includes("INSERT INTO sportsbook_v2_prices")));
  assert.ok(statements.some(item=>item.sql.includes("activate_observed_regular_v1_ht_mappings")));
  assert.ok(statements.some(item=>item.sql.includes("activate_observed_regular_v1_ft_mappings")));
});

test("Regular v1 FT mapping migration keeps unobserved contracts pending and requires complete observed outcomes",async()=>{
  const {readFile}=await import("node:fs/promises");
  const path=fileURLToPath(new URL("../migrations/075_regular_v1_ft_mapping_verification.sql",import.meta.url));
  const sql=await readFile(path,"utf8");
  for(const token of [
    "'2','3way','FT'","'3','total','FT'","'5','asian_handicap','FT'",
    "'SOCCER_1X2_3WAY','PENDING',FALSE",
    "'SOCCER_TOTALS_2WAY','PENDING',FALSE",
    "'SOCCER_ASIAN_HANDICAP_2WAY','PENDING',FALSE",
    "activate_observed_regular_v1_ft_mappings",
    "requires_observed_complete_market","provider_book_id IS NOT NULL",
    "COUNT(DISTINCT lower(price.outcome_type))=3",
    "COUNT(DISTINCT lower(price.outcome_type))=2"
  ])assert.ok(sql.includes(token),token);
  assert.doesNotMatch(sql,/UPDATE\s+sportsbook_v2_provider_market_mappings[\s\S]*?SET\s+mapping_status='VERIFIED'[\s\S]*?WHERE[\s\S]*?OR\s+TRUE/i);
});

test("Regular v1 schema migration is additive and does not retire FT rows", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../migrations/059_sportsbook_regular_v1_ht_1x2_mapping.sql",import.meta.url));
  const sql=await readFile(path,"utf8");
  for(const token of [
    "oddscomparison-regular-v1","'102'","'1x2_half_time'","'HT'",
    "activate_observed_regular_v1_ht_mappings","'home'","'draw'","'away'"
  ]) assert.ok(sql.includes(token),token);
  assert.doesNotMatch(sql,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});


test("Regular v1 event schedule must explicitly confirm start_time_tbd=false", () => {
  const uncertain = structuredClone(payload);
  delete uncertain.sport_events[0].sport_event.start_time_tbd;
  const event = normalizeRegularV1DailySchedule(
    uncertain,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(event.startTimeConfirmed,false);
  assert.equal(event.markets[0].live,false);
});

test("Regular v1 rejects malformed replaced_by IDs instead of dropping the replacement", () => {
  const malformed = structuredClone(payload);
  malformed.sport_events[0].sport_event.replaced_by = "unknown-event-id";
  assert.throws(
    () => normalizeRegularV1DailySchedule(malformed,"sr:sport:1","2026-12-12"),
    /SPORTRADAR_REGULAR_V1_REPLACED_BY_INVALID/
  );
});

test("Regular v1 daily and single-event adapters accept documented wrapper and singleton market shapes",()=>{
  const fetchedAt="2026-12-11T02:31:20.000Z";
  const market=structuredClone(payload.sport_events[0].markets[0]);
  const event=structuredClone(payload.sport_events[0].sport_event);
  const dailyWrapped=normalizeRegularV1DailySchedule({
    generated_at:payload.generated_at,
    sport_events:[{sport_event:event,sport_event_markets:{markets:market}}]
  },"sr:sport:1","2026-12-12",fetchedAt);
  const singleWrapped=normalizeRegularV1SportEventMarkets({
    generated_at:payload.generated_at,
    sport_event:event,
    sport_event_markets:{markets:market}
  },fetchedAt);
  const singleArray=normalizeRegularV1SportEventMarkets({
    generated_at:payload.generated_at,sport_event:event,markets:[market]
  },fetchedAt);
  assert.equal(dailyWrapped[0].markets.length,1);
  assert.equal(singleWrapped.markets.length,1);
  assert.equal(singleArray.markets.length,1);
  assert.equal(singleWrapped.markets[0].books[0].outcomes.length,3);
  assert.throws(()=>normalizeRegularV1SportEventMarkets({
    sport_event:event,sport_event_markets:{}
  },fetchedAt),/SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID/);
});
test("Regular v1 diagnostics count HT markets and complete outcomes without recording prices or bookmaker identities", () => {
  const summary=summarizeRegularV1MarketCoverage({
    sport_events: [payload.sport_events[0], { markets:[] }]
  });
  assert.deepEqual(summary,{
    eventCount:2,
    htEventCount:1,
    htMarketCount:1,
    htBookCount:1,
    htCompleteBookCount:1,
    htOutcomeCounts:{home:1,draw:1,away:1},
    marketCoverage:[{
      marketId:"102",marketName:"1x2_half_time",eventCount:1,marketCount:1,
      bookCount:1,outcomeCount:3
    }]
  });
});

test("Regular v1 duplicate pagination diagnostics identify both page positions and event ID", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const rows=start===0
        ? [{id:"sr:sport_event:700",scheduled:"2026-12-12T12:00:00Z",markets:[]}]
        : [{id:"sr:sport_event:700",scheduled:"2026-12-12T12:00:00Z",markets:[]}];
      return {
        ok:true,status:200,
        headers:{get:name=>name==="x-offset"?String(start):name==="x-result"?"1":name==="x-max-results"?"2":null},
        json:async()=>({sport_events:rows})
      };
    }
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:1,maxPages:3}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_DUPLICATE_EVENT" &&
      error.offset===1 && error.pageItemIndex===0 &&
      error.duplicateEventId==="sr:sport_event:700" &&
      error.firstOffset===0 && error.firstPageItemIndex===0
  );
});

test("Regular v1 schedule pagination continues after a full 100-event page and reports capped results incomplete", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const offsets=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      offsets.push(Number(parsed.searchParams.get("start")));
      const rows=offsets.length===1
        ? Array.from({length:100},(_,i)=>({id:"sr:sport_event:"+i,scheduled:"2026-12-11T12:00:00Z",markets:[]}))
        : [];
      return {ok:true,status:200,headers:{get:()=>null},json:async()=>({sport_events:rows})};
    }
  });
  const result=await client.getAllRegularDailySchedule("sr:sport:1","2026-12-11",{pageSize:100,maxPages:2});
  assert.deepEqual(offsets,[0,100]);
  assert.equal(result.pagination.complete,true);
  assert.equal(result.pagination.received,100);

  const cappedClient=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async()=>({
      ok:true,status:200,headers:{get:()=>null},
      json:async()=>({sport_events:Array.from({length:100},(_,i)=>({sport_event:{id:"sr:sport_event:"+i},markets:[]}))})
    })
  });
  const capped=await cappedClient.getAllRegularDailySchedule("sr:sport:1","2026-12-11",{pageSize:100,maxPages:1});
  assert.equal(capped.pagination.complete,false);
});

test("the production worker supervisor launches only current trial and internal workers behind explicit flags", async () => {
  const { readFile }=await import("node:fs/promises");
  const { fileURLToPath }=await import("node:url");
  const path=fileURLToPath(new URL("../src/sportsbook-next/worker-supervisor.js",import.meta.url));
  const source=await readFile(path,"utf8");
  assert.equal(source.includes("odds-comparison-prematch-v2"),false);
  assert.equal(source.includes("backend/src/sportsbook-next/worker.js"),false);
  assert.match(source,/name: "odds-comparison-regular-v1"/);
  assert.equal(source.includes("regular-v1-worker.js"),true);
  assert.equal(source.includes("SPORTRADAR_REGULAR_ENABLED"),true);
  assert.match(source,/name: "soccer-v4-results"/);
  assert.match(source,/name: "soccer-v4-fixtures-timeline"/);
  assert.match(source,/name: "sportsbook-settlement"/);
  assert.match(source,/name: "sportsbook-internal-model"/);
  assert.equal(source.includes("SPORTSBOOK_INTERNAL_MODEL_ENABLED"),true);
  const image=fileURLToPath(new URL("../../deploy/Dockerfile.sportsbook-v2-worker",import.meta.url));
  const dockerfile=await readFile(image,"utf8");
  assert.doesNotMatch(dockerfile,/SPORTRADAR_ODDS_ENABLED|sportsbook-next\/worker\.js/);
  assert.match(dockerfile,/SPORTRADAR_REGULAR_ENABLED=false/);
});
test("HT mapping migration adds provider product identity without destructive ticket migration", async () => {
  const {readFile}=await import("node:fs/promises");
  const {fileURLToPath}=await import("node:url");
  const path=fileURLToPath(new URL("../migrations/059_sportsbook_regular_v1_ht_1x2_mapping.sql",import.meta.url));
  const sql=await readFile(path,"utf8");
  assert.match(sql,/ALTER TABLE sportsbook_v2_ticket_legs\s+ADD COLUMN IF NOT EXISTS provider_product TEXT/i);
  assert.doesNotMatch(sql,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});


test("Regular v1 retrieves a 1,142-event daily schedule with 99-item pages inside the 12-page limit", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const requests=[];
  const total=1142;
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const limit=Number(parsed.searchParams.get("limit"));
      requests.push({start,limit});
      const count=Math.max(0,Math.min(limit,total-start));
      const rows=Array.from({length:count},(_,index)=>({
        sport_event:{id:"sr:sport_event:"+(start+index+1)},markets:[]
      }));
      return {
        ok:true,status:200,
        headers:{get:name=>name==="x-offset"?String(start):name==="x-result"?String(count):name==="x-max-results"?String(total):null},
        json:async()=>({generated_at:"2026-12-12T00:00:00Z",sport_events:rows})
      };
    }
  });
  const result=await client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:config.pageSize,maxPages:config.maxPagesPerDate});
  assert.equal(result.pagination.complete,true);
  assert.deepEqual(result.pagination,{pages:12,received:1142,total:1142,headerCountMismatches:0,complete:true});
  assert.deepEqual(requests.map(request=>request.start),[0,99,198,297,396,495,594,693,792,891,990,1089]);
  assert.ok(requests.every(request=>request.limit===99));
});

test("Regular v1 pagination completes exact full-page totals from documented response headers", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const offsets=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      offsets.push(start);
      const rows=Array.from({length:100},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+(start+i)},markets:[]
      }));
      return {
        ok:true,status:200,
        headers:{get:name=>{
          if(name==="x-offset")return String(start);
          if(name==="x-result")return "100";
          if(name==="x-max-results")return "200";
          return null;
        }},
        json:async()=>({sport_events:rows})
      };
    }
  });
  const result=await client.getAllRegularDailySchedule("sr:sport:1","2026-12-11",{pageSize:100,maxPages:2});
  assert.deepEqual(offsets,[0,100]);
  assert.deepEqual(result.pagination,{pages:2,received:200,total:200,headerCountMismatches:0,complete:true});
});


test("Regular v1 recovers a 98-of-99 JSON page from XML at the same offset, including HT market 102", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const attempts=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const format=parsed.pathname.endsWith(".xml")?"xml":"json";
      attempts.push({start,format});
      const headers={get:name=>{
        if(name==="x-offset")return String(start);
        if(name==="x-result")return "99";
        if(name==="x-max-results")return "198";
        if(name==="content-type")return format==="xml"?"application/xml":"application/json";
        return null;
      }};
      if(format==="xml"){
        const rows=Array.from({length:99},(_,i)=>{
          const id=start+i+1;
          return '<sport_event id="sr:match:'+id+'" scheduled="2026-12-12T12:00:00Z" start_time_tbd="false">' +
            '<tournament id="sr:tournament:17" name="Premier League"/>' +
            '<sport_event_context><sport id="sr:sport:1" name="Soccer"/>' +
            '<category id="sr:category:1" name="England"/>' +
            '<competition id="sr:competition:17" name="Premier League"/></sport_event_context>' +
            '<competitors>' +
            '<competitor id="sr:competitor:1" name="Home FC" qualifier="home"/>' +
            '<competitor id="sr:competitor:2" name="Away FC" qualifier="away"/>' +
            '</competitors>' +
            '<markets>' +
            '<market odds_type_id="2" name="3way"><books><book id="sr:book:6" name="Book"><outcomes>' +
            '<outcome odds_field_id="1" type="home" odds="2.0"/>' +
            '<outcome odds_field_id="2" type="draw" odds="3.0"/>' +
            '<outcome odds_field_id="3" type="away" odds="4.0"/>' +
            '</outcomes></book></books></market>' +
            '<market odds_type_id="3" name="total"><books><book id="sr:book:6" name="Book"><outcomes>' +
            '<outcome odds_field_id="4" type="over" total="2.5" odds="1.9"/>' +
            '<outcome odds_field_id="5" type="under" total="2.5" odds="1.9"/>' +
            '<outcome odds_field_id="4" type="over" total="3.5" odds="2.2"/>' +
            '<outcome odds_field_id="5" type="under" total="3.5" odds="1.7"/>' +
            '</outcomes></book></books></market>' +
            '<market odds_type_id="5" name="handicap"><books><book id="sr:book:6" name="Book"><outcomes>' +
            '<outcome odds_field_id="6" type="home" handicap="0.5" odds="1.9"/>' +
            '<outcome odds_field_id="7" type="away" handicap="-0.5" odds="1.9"/>' +
            '</outcomes></book></books></market>' +
            '<market odds_type_id="5" name="handicap"><books><book id="sr:book:6" name="Book"><outcomes>' +
            '<outcome odds_field_id="16" type="home" handicap="1.5" odds="2.1"/>' +
            '<outcome odds_field_id="17" type="away" handicap="-1.5" odds="1.8"/>' +
            '</outcomes></book></books></market>' +
            '<market odds_type_id="102" name="1x2_half_time"><books><book id="sr:book:6" name="Book"><outcomes>' +
            '<outcome odds_field_id="8" type="home" odds="2.0"/>' +
            '<outcome odds_field_id="9" type="draw" odds="3.0"/>' +
            '<outcome odds_field_id="10" type="away" odds="4.0"/>' +
            '</outcomes></book></books></market>' +
            '</markets></sport_event>';
        }).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule generated_at="2026-12-12T00:00:00Z">'+rows+'</schedule>'};
      }
      const count=start===0?99:98;
      const rows=Array.from({length:count},(_,i)=>{
        const id=start+i+1;
        const markets=id===100?[{
          odds_type_id:3,name:"total",books:[{
            id:"sr:book:6",name:"Book",outcomes:[
              {odds_field_id:4,type:"over",total:"2.5",odds:"1.9"},
              {odds_field_id:5,type:"under",total:"2.5",odds:"1.9"},
              {odds_field_id:4,type:"over",total:"3.5",odds:"2.2"}
            ]
          }]
        }]:[];
        return {
          sport_event:{
            id:"sr:sport_event:"+id,
            scheduled:id===100?"not-a-valid-date":"2026-12-12T12:00:00Z",
            ...(id===100?{
              competitors:[
                {name:"Home FC",qualifier:"home"},
                {name:"Away FC",qualifier:"away"}
              ],
              sport_event_context:{competition:{name:"Premier League"}}
            }:{})
          },
          markets
        };
      });
      return {ok:true,status:200,headers,json:async()=>({
        generated_at:"2026-12-12T00:00:00Z",sport_events:rows
      })};
    }
  });
  const result=await client.getAllRegularDailySchedule(
    "sr:sport:1","2026-12-12",{pageSize:99,maxPages:12}
  );
  assert.deepEqual(attempts,[
    {start:0,format:"json"},
    {start:99,format:"json"},
    {start:99,format:"xml"}
  ]);
  assert.equal(result.pagination.complete,true);
  assert.equal(result.pagination.received,198);
  assert.equal(result.pagination.headerCountMismatches,1);
  const recovered=result.body.sport_events.find(item=>
    (item.sport_event?.id ?? item.id)==="sr:sport_event:198"
  );
  assert.ok(recovered);
  assert.equal(recovered.sport_event.scheduled,"2026-12-12T12:00:00Z");
  assert.equal(recovered.sport_event.start_time_tbd,false);
  assert.deepEqual(recovered.sport_event.competitors,[
    {id:"sr:competitor:1",name:"Home FC",qualifier:"home"},
    {id:"sr:competitor:2",name:"Away FC",qualifier:"away"}
  ]);
  assert.deepEqual(recovered.sport_event.tournament,{id:"sr:tournament:17",name:"Premier League"});
  assert.deepEqual(recovered.sport_event.sport_event_context,{
    sport:{id:"sr:sport:1",name:"Soccer"},
    category:{id:"sr:category:1",name:"England"},
    competition:{id:"sr:competition:17",name:"Premier League"}
  });
  assert.deepEqual(recovered.markets.map(market=>String(market.odds_type_id)).sort(),["102","2","3","5","5"]);
  const mergedExisting=result.body.sport_events.find(item=>
    (item.sport_event?.id ?? item.id)==="sr:sport_event:100"
  );
  assert.deepEqual(mergedExisting.markets.map(market=>String(market.odds_type_id)).sort(),["102","2","3","5","5"]);
  const mergedTotalMarket=mergedExisting.markets.find(market=>String(market.odds_type_id)==="3");
  assert.deepEqual(mergedTotalMarket.books[0].outcomes.map(outcome=>[outcome.type,outcome.total]),[
    ["over","2.5"],["under","2.5"],["over","3.5"],["under","3.5"]
  ]);
  assert.deepEqual(mergedExisting.sport_event.competitors,[
    {id:"sr:competitor:1",name:"Home FC",qualifier:"home"},
    {id:"sr:competitor:2",name:"Away FC",qualifier:"away"}
  ]);
  assert.equal(mergedExisting.sport_event.sport_event_context.competition.id,"sr:competition:17");
  assert.deepEqual(mergedExisting.sport_event.tournament,{id:"sr:tournament:17",name:"Premier League"});
  assert.equal(mergedExisting.sport_event.scheduled,"2026-12-12T12:00:00Z");
  const normalizedRecovered=normalizeRegularV1DailySchedule(
    {generated_at:"2026-12-12T00:00:00Z",sport_events:[recovered]},
    "sr:sport:1","2026-12-12","2026-12-12T00:00:01Z"
  )[0];
  assert.deepEqual(normalizedRecovered.markets.map(market=>market.marketCode).sort(),[
    "SOCCER_1X2_3WAY","SOCCER_1X2_3WAY",
    "SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_ASIAN_HANDICAP_2WAY",
    "SOCCER_TOTALS_2WAY","SOCCER_TOTALS_2WAY"
  ].sort());
  assert.ok(normalizedRecovered.markets.some(market=>market.key==="regular-v1:5|asian_handicap|handicap=0.5"));
  assert.ok(normalizedRecovered.markets.some(market=>market.key==="regular-v1:3|total|total=2.5"));
  assert.ok(normalizedRecovered.markets.some(market=>market.key==="regular-v1:3|total|total=3.5"));
  assert.ok(normalizedRecovered.markets.some(market=>market.key==="regular-v1:5|asian_handicap|handicap=1.5"));
  assert.equal(normalizedRecovered.home,"Home FC");
  assert.equal(normalizedRecovered.away,"Away FC");
  assert.equal(normalizedRecovered.competitionId,"sr:competition:17");
  assert.equal(normalizedRecovered.competition,"England · Premier League");
});

test("Regular v1 tolerates provider-filtered events when JSON and XML agree and advances cursor by X-Result", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const attempts=[];
  const warnings=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    onWarning:warning=>warnings.push(warning),
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const format=parsed.pathname.endsWith(".xml")?"xml":"json";
      attempts.push({start,format});
      const headers={get:name=>{
        if(name==="x-offset")return String(start);
        if(name==="x-result")return "99";
        if(name==="x-max-results")return "297";
        return null;
      }};
      if(format==="xml") {
        const xmlRows=Array.from({length:97},(_,i)=>
          '<sport_event id="sr:match:'+(1000+i)+'" scheduled="2026-12-12T12:00:00Z"/>'
        ).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+xmlRows+'</schedule>'};
      }
      const count=start===99?97:99;
      const firstId=start===0?1:start===99?1000:2000;
      const rows=Array.from({length:count},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+(firstId+i),scheduled:"2026-12-12T12:00:00Z"},
        markets:[]
      }));
      return {ok:true,status:200,headers,json:async()=>({
        generated_at:"2026-12-12T00:00:00Z",sport_events:rows
      })};
    }
  });
  const result=await client.getAllRegularDailySchedule(
    "sr:sport:1","2026-12-12",{pageSize:99,maxPages:12}
  );
  assert.deepEqual(attempts,[
    {start:0,format:"json"},
    {start:99,format:"json"},
    {start:99,format:"xml"},
    {start:198,format:"json"}
  ]);
  assert.equal(result.pagination.complete,true);
  assert.equal(result.pagination.pages,3);
  assert.equal(result.pagination.received,295);
  assert.equal(result.pagination.total,297);
  assert.equal(result.pagination.headerCountMismatches,1);
  assert.deepEqual(warnings,[{
    code:"SPORTRADAR_REGULAR_PAGINATION_PROVIDER_FILTERED",
    offset:99,limit:99,resultHeader:99,mergedUniqueCount:97,
    filteredCount:2,xmlEventCount:97
  }]);
});

test("Regular v1 tolerates a 7 percent same-offset JSON/XML provider filter gap", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const attempts=[];
  const warnings=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    onWarning:warning=>warnings.push(warning),
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const format=parsed.pathname.endsWith(".xml")?"xml":"json";
      attempts.push({start,format});
      const headers={get:name=>{
        if(name==="x-offset")return String(start);
        if(name==="x-result")return "99";
        if(name==="x-max-results")return "297";
        return null;
      }};
      if(format==="xml") {
        const xmlRows=Array.from({length:92},(_,i)=>
          '<sport_event id="sr:match:'+(1000+i)+'" scheduled="2026-12-12T12:00:00Z"/>'
        ).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+xmlRows+'</schedule>'};
      }
      const count=start===99?92:99;
      const firstId=start===0?1:start===99?1000:2000;
      const rows=Array.from({length:count},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+(firstId+i),scheduled:"2026-12-12T12:00:00Z"},
        markets:[]
      }));
      return {ok:true,status:200,headers,json:async()=>({
        generated_at:"2026-12-12T00:00:00Z",sport_events:rows
      })};
    }
  });
  const result=await client.getAllRegularDailySchedule(
    "sr:sport:1","2026-12-12",{pageSize:99,maxPages:12}
  );
  assert.deepEqual(attempts,[
    {start:0,format:"json"},
    {start:99,format:"json"},
    {start:99,format:"xml"},
    {start:198,format:"json"}
  ]);
  assert.equal(result.pagination.complete,true);
  assert.equal(result.pagination.pages,3);
  assert.equal(result.pagination.received,290);
  assert.equal(result.pagination.total,297);
  assert.equal(result.pagination.headerCountMismatches,1);
  assert.deepEqual(warnings,[{
    code:"SPORTRADAR_REGULAR_PAGINATION_PROVIDER_FILTERED",
    offset:99,limit:99,resultHeader:99,mergedUniqueCount:92,
    filteredCount:7,xmlEventCount:92
  }]);
});

test("Regular v1 tolerates a 20 percent same-offset JSON/XML provider filter gap at the lower coverage bound", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const attempts=[];
  const warnings=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    onWarning:warning=>warnings.push(warning),
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const format=parsed.pathname.endsWith(".xml")?"xml":"json";
      attempts.push(format);
      const headers={get:name=>{
        if(name==="x-offset")return "0";
        if(name==="x-result")return "99";
        if(name==="x-max-results")return "99";
        return null;
      }};
      if(format==="xml") {
        const xmlRows=Array.from({length:79},(_,i)=>
          '<sport_event id="sr:match:'+(1000+i)+'" scheduled="2026-12-12T12:00:00Z"/>'
        ).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+xmlRows+'</schedule>'};
      }
      const rows=Array.from({length:79},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+(1000+i),scheduled:"2026-12-12T12:00:00Z"},
        markets:[]
      }));
      return {ok:true,status:200,headers,json:async()=>({
        generated_at:"2026-12-12T00:00:00Z",sport_events:rows
      })};
    }
  });
  const result=await client.getAllRegularDailySchedule(
    "sr:sport:1","2026-12-12",{pageSize:99,maxPages:12}
  );
  assert.deepEqual(attempts,["json","xml"]);
  assert.equal(result.pagination.complete,true);
  assert.equal(result.pagination.pages,1);
  assert.equal(result.pagination.received,79);
  assert.equal(result.pagination.total,99);
  assert.equal(result.pagination.headerCountMismatches,1);
  assert.deepEqual(warnings,[{
    code:"SPORTRADAR_REGULAR_PAGINATION_PROVIDER_FILTERED",
    offset:0,limit:99,resultHeader:99,mergedUniqueCount:79,
    filteredCount:20,xmlEventCount:79
  }]);
});

test("Regular v1 rejects a short page before the advertised pagination total", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async()=>({
      ok:true,status:200,
      headers:{get:name=>name==="x-max-results"?"150":name==="x-result"?"50":null},
      json:async()=>({sport_events:Array.from({length:50},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+i},markets:[]
      }))})
    })
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-11",{pageSize:100,maxPages:2}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_SHORT_PAGE"
  );
});


test("Regular v1 fails closed when JSON and XML unique event counts still disagree with X-Result", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const isXml=parsed.pathname.endsWith(".xml");
      const headers={get:name=>{
        if(name==="x-offset")return "0";
        if(name==="x-result")return "100";
        if(name==="x-max-results")return "1036";
        return null;
      }};
      if(isXml) {
        const xml=Array.from({length:79},(_,i)=>
          '<sport_event id="sr:match:'+(100+i)+'" scheduled="2026-12-12T12:00:00Z"/>'
        ).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+xml+'</schedule>'};
      }
      return {
        ok:true,status:200,headers,
        json:async()=>({sport_events:Array.from({length:79},(_,i)=>({
          sport_event:{id:"sr:sport_event:"+(100+i),scheduled:"2026-12-12T12:00:00Z"},markets:[]
        }))})
      };
    }
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:100,maxPages:12}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_COUNT_MISMATCH" &&
      error.offset===0 && error.limit===100 && error.pageEventCount===79 &&
      error.resultHeader===100 && error.maxResultsHeader===1036 &&
      error.xmlProbe.uniqueCombinedEventCount===79 &&
      Array.isArray(error.partialEvents) && error.partialEvents.length===79
  );
});

test("Regular v1 preserves validated partial rows when XML pagination headers conflict",async()=>{
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const isXml=parsed.pathname.endsWith(".xml");
      const headers={get:name=>{
        if(name==="x-offset")return "0";
        if(name==="x-result")return "100";
        if(name==="x-max-results")return isXml?"1002":"1000";
        return null;
      }};
      if(isXml){
        const xml=Array.from({length:79},(_,i)=>
          '<sport_event id="sr:match:'+(300+i)+'" scheduled="2026-12-12T12:00:00Z"/>'
        ).join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+xml+'</schedule>'};
      }
      return {
        ok:true,status:200,headers,
        json:async()=>({generated_at:"2026-12-12T10:00:00Z",sport_events:Array.from({length:79},(_,i)=>({
          sport_event:{id:"sr:sport_event:"+(300+i),scheduled:"2026-12-12T12:00:00Z"},markets:[]
        }))})
      };
    }
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:100,maxPages:12}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_HEADER_INVALID"&&
      Array.isArray(error.partialEvents)&&error.partialEvents.length===79&&
      error.partialGeneratedAt==="2026-12-12T10:00:00Z"&&error.partialPageOffset===0
  );
});


test("Regular v1 invalid event identity returns safe structural diagnostics", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{ requireQuota: false,
    beforeRequest:async()=>{},
    fetchImpl:async()=>({
      ok:true,status:200,
      headers:{get:name=>{
        if(name==="x-offset")return "0";
        if(name==="x-result")return "1";
        if(name==="x-max-results")return "1";
        return null;
      }},
      json:async()=>({sport_events:[{
        sport_event:{id:"sr:sport_event:abc",scheduled:"2026-12-12T10:00:00Z"},
        markets:[]
      }]})
    })
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:100,maxPages:1}),
    error=>error.code==="SPORTRADAR_REGULAR_EVENT_ID_INVALID" &&
      error.offset===0 && error.pageItemIndex===0 &&
      error.sportEventType==="object" &&
      error.sportEventKeys.includes("id") &&
      error.sportEventIdType==="string" &&
      error.sportEventIdPreview==="sr:sport_event:abc" &&
      error.sportEventIdLength===18
  );
});

test("Regular v1 worker exits without provider or database access when disabled", () => {
  const workerPath=fileURLToPath(new URL("../src/sportsbook-next/regular-v1-worker.js",import.meta.url));
  const result=spawnSync(process.execPath,[workerPath],{
    encoding:"utf8",timeout:5000,
    env:{...process.env,SPORTRADAR_REGULAR_ENABLED:"false"}
  });
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/worker disabled; no provider requests or database writes will be made/);
});


test("Regular v1 market probe summarizes FT/HT market structure without copying odds values", () => {
  const summary=summarizeRegularV1MarketProbe({
    generated_at:"2026-12-20T10:00:00Z",
    sport_event:{id:"sr:match:12345",status:"not_started"},
    markets:[
      {odds_type_id:2,name:"three_way",books:[{id:"book-1",outcomes:[
        {type:"home",name:"Home",odds_field_id:1,odds:2.1},
        {type:"draw",name:"Draw",odds_field_id:2,odds:3.2},
        {type:"away",name:"Away",odds_field_id:3,odds:4.1}
      ]}]},
      {odds_type_id:3,name:"total",specifiers:"total=2.5",books:[{id:"book-2",outcomes:[
        {type:"over",name:"Over",odds_field_id:4,total:2.5,odds:1.9}
      ]}]},
      {odds_type_id:5,name:"handicap",specifiers:"hcp=-0.5",books:[]}
    ]
  });
  assert.equal(summary.eventId,"sr:match:12345");
  assert.deepEqual(summary.markets.map(item=>item.marketId),["2","3","5"]);
  assert.equal(summary.markets[1].outcomes[0].line,2.5);
  assert.equal(summary.markets[0].outcomes[0].oddsPresent,true);
  assert.equal(Object.hasOwn(summary.markets[0].outcomes[0],"odds"),false);
});

test("Regular v1 market probe rejects invalid event IDs and remains opt-in", () => {
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv, SPORTRADAR_REGULAR_MARKET_PROBE_EVENT_ID:"invalid"
  }), /SPORTRADAR_REGULAR_MARKET_PROBE_EVENT_ID/);
  assert.equal(loadRegularV1Config(enabledEnv).marketProbeEventId,null);
});


test("Regular v1 market probe accepts a market-only event response and uses the requested event ID", () => {
  const summary=summarizeRegularV1MarketProbe({
    generated_at:"2026-12-20T10:00:00Z",
    markets:[{id:"sr:market:2",name:"3way",books:[]}]
  },"sr:sport_event:73576792");
  assert.equal(summary.eventId,"sr:sport_event:73576792");
  assert.equal(summary.marketCount,1);
  assert.equal(summary.markets[0].marketId,"sr:market:2");
});

test("Regular v1 market probe shape errors expose keys but never provider values", () => {
  assert.throws(
    () => summarizeRegularV1MarketProbe({unexpected:{secretValue:"not-for-logs"}}),
    error => error.code==="SPORTRADAR_REGULAR_MARKET_PROBE_SHAPE_INVALID"
      && error.topLevelKeys.includes("unexpected")
      && !JSON.stringify(error).includes("not-for-logs")
  );
});


test("Regular v1 market probe reads markets nested inside the sport_event envelope", () => {
  const summary=summarizeRegularV1MarketProbe({
    generated_at:"2026-12-20T10:00:00Z",
    schema:"regular-v1",
    sport_event:{
      id:"sr:match:73576792",
      status:"not_started",
      markets:[
        {odds_type_id:2,name:"3way",books:[{id:"sr:book:1",outcomes:[
          {type:"home",name:"Home",odds_field_id:1,odds:2.1}
        ]}]},
        {odds_type_id:3,name:"total",specifiers:"total=2.5",books:[]},
        {odds_type_id:5,name:"asian_handicap",specifiers:"hcp=-0.5",books:[]}
      ]
    }
  },"sr:sport_event:73576792");
  assert.equal(summary.eventId,"sr:match:73576792");
  assert.deepEqual(summary.markets.map(item=>item.marketId),["2","3","5"]);
});


test("Regular v1 daily schedule coverage probe locates the canonical event and market IDs", () => {
  const coverage=summarizeRegularV1DailyScheduleMarketCoverage({
    sport_events:[{
      sport_event:{id:"sr:match:73576792",scheduled:"2026-12-20T08:30:00Z"},
      markets:[
        {odds_type_id:2,name:"3way",books:[{outcomes:[{}, {}, {}]}]},
        {odds_type_id:3,name:"total",books:[{outcomes:[{}, {}]}]},
        {odds_type_id:5,name:"asian_handicap",books:[{outcomes:[{}, {}]}]}
      ]
    }]
  },"sr:sport_event:73576792");
  assert.equal(coverage.targetEventFound,true);
  assert.deepEqual(coverage.targetMarkets.map(item=>item.marketId),["2","3","5"]);
  assert.deepEqual(coverage.pageMarketCoverage.map(item=>item.marketId),["2","3","5"]);
});


function expandedRegularV1Payload() {
  const value=structuredClone(payload);
  const market=(odds_type_id,name,books)=>({odds_type_id,name,last_updated:null,books});
  const book=(id,outcomes)=>({id,name:"Book "+id,outcomes});
  const outcome=(type,odds_field_id,odds,extra={})=>({
    type,odds_field_id,odds:String(odds),...extra
  });
  value.sport_events[0].markets=[
    market(2,"3way",[book("ft-1x2",[
      outcome("home",3,2.1),outcome("draw",4,3.4),outcome("away",5,3.8)
    ])]),
    market(3,"total",[book("totals",[
      outcome("over",7,1.9,{total:"2.5"}),outcome("under",8,1.95,{total:"2.5"}),
      outcome("over",7,2.05,{total:"2.75"}),outcome("under",8,1.8,{total:"2.75"})
    ])]),
    market(5,"handicap",[book("three-way-handicap",[
      outcome("home",14,1.9,{handicap:"1"}),outcome("draw",15,3.2,{handicap:"1"}),
      outcome("away",16,4.1,{handicap:"-1"})
    ])]),
    market(5,"asian_handicap",[
      book("asian-05",[
        outcome("home",14,1.92,{handicap:"0.5"}),
        outcome("away",15,1.94,{handicap:"-0.5"})
      ]),
      book("asian-075",[
        outcome("home",14,2.02,{handicap:"0.75"}),
        outcome("away",15,1.82,{handicap:"-0.75"})
      ])
    ]),
    structuredClone(payload.sport_events[0].markets[0])
  ];
  return value;
}

test("Regular v1 normalizes observed FT 1X2, totals and Asian Handicap without accepting three-way handicap",()=>{
  const events=normalizeRegularV1DailySchedule(
    expandedRegularV1Payload(),"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const markets=events[0].markets;
  assert.deepEqual(markets.map(item=>item.key).sort(),[
    "regular-v1:102|1x2_half_time",
    "regular-v1:2|3way",
    "regular-v1:3|total|total=2.5",
    "regular-v1:3|total|total=2.75",
    "regular-v1:5|asian_handicap|handicap=0.5",
    "regular-v1:5|asian_handicap|handicap=0.75"
  ]);
  const ft=markets.find(item=>item.key==="regular-v1:2|3way");
  assert.equal(ft.periodCode,"FT");
  assert.equal(ft.marketCode,"SOCCER_1X2_3WAY");
  assert.deepEqual(ft.books[0].outcomes.map(item=>item.type),["home","draw","away"]);
  const total25=markets.find(item=>item.key==="regular-v1:3|total|total=2.5");
  const total275=markets.find(item=>item.key==="regular-v1:3|total|total=2.75");
  assert.equal(total25.lineValue,2.5);
  assert.equal(total275.lineValue,2.75);
  assert.equal(total25.books[0].outcomes[0].selectionKey,"field:7|over|total=2.5");
  const ah=markets.find(item=>item.key==="regular-v1:5|asian_handicap|handicap=0.5");
  assert.equal(ah.lineValue,0.5);
  assert.deepEqual(ah.books[0].outcomes.map(item=>item.line),[0.5,-0.5]);
  assert.equal(ah.books[0].outcomes[1].selectionKey,"field:15|away|handicap=-0.5");
});

test("Regular v1 single-event endpoint accepts the observed nested sport_event.markets envelope",()=>{
  const expanded=expandedRegularV1Payload();
  const source=expanded.sport_events[0];
  const event=normalizeRegularV1SportEventMarkets({
    generated_at:expanded.generated_at,
    sport_event:{...source.sport_event,markets:source.markets}
  },"2026-12-11T02:31:20.000Z");
  assert.ok(event.markets.some(item=>item.key==="regular-v1:2|3way"));
  assert.ok(event.markets.some(item=>item.key==="regular-v1:3|total|total=2.5"));
  assert.ok(event.markets.some(item=>item.key==="regular-v1:5|asian_handicap|handicap=0.5"));
});

test("Regular v1 repository persists supported FT line markets without touching settlement tables",async()=>{
  const events=normalizeRegularV1DailySchedule(
    expandedRegularV1Payload(),"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const statements=[];
  const transaction=async callback=>callback({
    query:async(sql,params)=>{
      statements.push({sql:String(sql),params});
      if(String(sql).includes("to_regprocedure"))return {rows:[{ht_available:true,ft_available:true}],rowCount:1};
      return {rows:[],rowCount:1};
    }
  });
  const result=await persistRegularV1Snapshot(events,"2026-12-11T02:31:20.000Z",{
    complete:true,
    scopes:[{sportId:"sr:sport:1",date:"2026-12-12",ids:[events[0].id]}],
    transaction
  });
  assert.deepEqual(result,{events:1,markets:6,prices:14});
  const marketInserts=statements.filter(item=>item.sql.includes("INSERT INTO sportsbook_v2_markets"));
  const priceInserts=statements.filter(item=>item.sql.includes("INSERT INTO sportsbook_v2_prices"));
  const persistedMarkets=marketInserts.flatMap(item=>JSON.parse(item.params[0]));
  const persistedPrices=priceInserts.flatMap(item=>JSON.parse(item.params[0]));
  assert.deepEqual(persistedMarkets.map(item=>item.provider_market_id).sort(),["102","2","3","3","5","5"]);
  assert.ok(persistedPrices.some(item=>item.line_value==="2.5"));
  assert.ok(persistedPrices.some(item=>item.line_value==="2.75"));
  assert.ok(persistedPrices.some(item=>item.line_value==="0.5"));
  assert.ok(persistedPrices.some(item=>item.line_value==="-0.5"));
  assert.equal(statements.some(item=>/sportsbook_(?:internal_|settlement|ledger)/i.test(item.sql)),false);
});


test("Regular v1 totals and Asian Handicap require explicit supported quarter-line values",()=>{
  const value=structuredClone(payload);
  value.sport_events[0].markets=[
    {odds_type_id:3,name:"total",books:[{id:"missing-total",outcomes:[
      {type:"over",odds_field_id:7,odds:"1.9"},
      {type:"under",odds_field_id:8,odds:"1.9"}
    ]}]},
    {odds_type_id:5,name:"asian_handicap",books:[{id:"missing-handicap",outcomes:[
      {type:"home",odds_field_id:14,odds:"1.9"},
      {type:"away",odds_field_id:15,odds:"1.9"}
    ]}]}
  ];
  const events=normalizeRegularV1DailySchedule(value,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z");
  assert.equal(events[0].markets.length,0);
});


test("Regular v1 partial persistence upserts only returned events and skips date-scope reconciliation",async()=>{
  const events=normalizeRegularV1DailySchedule(
    expandedRegularV1Payload(),"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const statements=[];
  const transaction=async callback=>callback({
    query:async(sql,params)=>{
      statements.push({sql:String(sql),params});
      if(String(sql).includes("to_regprocedure"))return {rows:[{available:false}],rowCount:1};
      return {rows:[],rowCount:1};
    }
  });
  const result=await persistRegularV1PartialSnapshot(events,"2026-12-11T02:31:20.000Z",{transaction});
  assert.deepEqual(result,{events:1,markets:6,prices:14});
  assert.ok(statements.some(item=>item.sql.includes("UPDATE sportsbook_v2_markets SET is_active=FALSE WHERE provider_event_id=ANY($1::text[])")));
  assert.equal(statements.some(item=>item.sql.includes("UPDATE sportsbook_v2_markets m SET is_active=FALSE FROM sportsbook_v2_events")),false);
  assert.equal(statements.some(item=>item.sql.includes("UPDATE sportsbook_v2_prices p SET is_active=FALSE FROM sportsbook_v2_events")),false);
  assert.equal(statements.some(item=>item.sql.includes("to_regprocedure")),false);
  assert.equal(statements.some(item=>item.sql.includes("activate_observed_regular_v1_ft_mappings")),false);
});

test("Regular v1 markets are always pre-match, regardless of event status or unknown live flags", () => {
  const uncertainStart = structuredClone(payload);
  uncertainStart.sport_events[0].sport_event.start_time_tbd = true;
  uncertainStart.sport_events[0].sport_event.status = "live";
  uncertainStart.sport_events[0].markets[0].is_live = true;
  const uncertainEvent = normalizeRegularV1DailySchedule(
    uncertainStart,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(uncertainEvent.startTimeConfirmed,false);
  assert.equal(uncertainEvent.markets[0].live,false);

  const endedEventPayload = structuredClone(payload);
  endedEventPayload.sport_events[0].sport_event.status = "ended";
  endedEventPayload.sport_events[0].markets[0].is_live = false;
  const endedEvent = normalizeRegularV1DailySchedule(
    endedEventPayload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(endedEvent.markets[0].live,false);

  const xmlBoolean = structuredClone(payload);
  xmlBoolean.sport_events[0].markets[0].is_live = "true";
  const xmlEvent = normalizeRegularV1DailySchedule(
    xmlBoolean,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(xmlEvent.markets[0].live,false);
});

test("Regular v1 rejects duplicate outcome types instead of silently selecting the first price",()=>{
  const duplicate1x2=expandedRegularV1Payload();
  const oneXTwo=duplicate1x2.sport_events[0].markets.find(market=>String(market.odds_type_id)==="2");
  oneXTwo.books[0].outcomes.push({...oneXTwo.books[0].outcomes[0],odds:"2.05"});
  const oneXTwoEvent=normalizeRegularV1DailySchedule(
    duplicate1x2,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(oneXTwoEvent.markets.some(market=>market.key==="regular-v1:2|3way"),false);

  const duplicateTotal=expandedRegularV1Payload();
  const total=duplicateTotal.sport_events[0].markets.find(market=>String(market.odds_type_id)==="3");
  const totalBook=total.books[0];
  totalBook.outcomes.push({...totalBook.outcomes[0],odds:"2.05"});
  const totalEvent=normalizeRegularV1DailySchedule(
    duplicateTotal,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(totalEvent.markets.some(market=>market.key==="regular-v1:3|total|total=2.5"),false);
  assert.equal(totalEvent.markets.some(market=>market.key==="regular-v1:3|total|total=2.75"),true);

  const duplicateHandicap=expandedRegularV1Payload();
  const handicap=duplicateHandicap.sport_events[0].markets.find(market=>
    String(market.odds_type_id)==="5"&&market.name==="asian_handicap"
  );
  const handicapBook=handicap.books.find(book=>book.id==="asian-05");
  handicapBook.outcomes.push({...handicapBook.outcomes[0],odds:"2.05"});
  const handicapEvent=normalizeRegularV1DailySchedule(
    duplicateHandicap,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  )[0];
  assert.equal(handicapEvent.markets.some(market=>market.key==="regular-v1:5|asian_handicap|handicap=0.5"),false);
  assert.equal(handicapEvent.markets.some(market=>market.key==="regular-v1:5|asian_handicap|handicap=0.75"),true);
});

test("Regular v1 pre-match-only backfill corrects legacy inferred live flags without touching ticket state",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {fileURLToPath}=await import("node:url");
  const path=fileURLToPath(new URL("../migrations/079_regular_v1_markets_prematch_only.sql",import.meta.url));
  const sql=await readFile(path,"utf8");
  for(const token of [
    "UPDATE public.sportsbook_v2_markets",
    "provider_market_key LIKE 'regular-v1:%'",
    "providerProduct' = 'oddscomparison-regular-v1'",
    "SET is_live = FALSE",
    "jsonb_set",
    "'{live}'",
    "'false'::jsonb"
  ])assert.ok(sql.includes(token),token);
  assert.doesNotMatch(sql,/\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\s+TABLE\b|sportsbook_v2_tickets|sportsbook_v2_ticket_legs/i);
});
