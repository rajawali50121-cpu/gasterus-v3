import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadRegularV1Config } from "../src/sportsbook-next/regular-v1-config.js";
import { SportradarClient } from "../src/sportsbook-next/sportradar-client.js";
import {
  buildRegularV1AggregateSnapshot,
  normalizeRegularV1DailySchedule,
  normalizeRegularV1SportEventMarkets
} from "../src/sportsbook-next/regular-v1-normalize.js";
import { __regularV1Quota, reserveRegularV1Call, getRegularV1QuotaUsage } from "../src/sportsbook-next/regular-v1-quota.js";
import { persistRegularV1Snapshot } from "../src/sportsbook-next/regular-v1-repository.js";
import { shouldRefreshRegularV1Date } from "../src/sportsbook-next/regular-v1-worker.js";
import { runRegularV1TournamentScheduleProbe, __regularV1TournamentProbe } from "../src/sportsbook-next/regular-v1-tournament-probe.js";

const enabledEnv = {
  SPORTRADAR_API_KEY: "test-key",
  SPORTRADAR_ACCESS_LEVEL: "trial",
  SPORTRADAR_REGULAR_ENABLED: "true",
  SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED: "true",
  SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS: "1000",
  SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE: "0",
  SPORTRADAR_REGULAR_REVALIDATION_MAX_CALLS_PER_30_DAYS: "160"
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

test("Regular v1 Trial config isolates its quota and preserves the ticket reserve", () => {
  const config = loadRegularV1Config(enabledEnv);
  assert.equal(config.enabled,true);
  assert.equal(config.regularBaseUrl,"https://api.sportradar.com/oddscomparison-rowt1/en/eu");
  assert.equal(config.pageSize,100);
  assert.equal(config.maxPagesPerDate,12);
  assert.equal(config.providerQuotaPer30Days,1000);
  assert.equal(config.internalMaxCallsPer30Days,800);
  assert.equal(config.providerRemainingAtBaseline,1000);
  assert.equal(config.managedBudgetPer30Days,800);
  assert.equal(config.workerCallsLimitPer30Days,480);
  assert.equal(config.headroomCallsPer30Days,160);
  assert.equal(config.betRevalidationCallsPer30Days,160);
  assert.equal(config.minimumWorkerCalls30Days,480);
  assert.equal(config.pollIntervalMs,72*60*60*1000);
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

test("Regular v1 config cannot exceed its daily cadence, horizon, page, or cycle ceilings", () => {
  for (const [name, value] of [
    ["SPORTRADAR_REGULAR_POLL_MINUTES","720"],
    ["SPORTRADAR_REGULAR_POLL_MINUTES","60"],
    ["SPORTRADAR_REGULAR_DAYS_AHEAD","2"],
    ["SPORTRADAR_REGULAR_PAGE_SIZE","101"],
    ["SPORTRADAR_REGULAR_MAX_PAGES_PER_DATE","13"],
    ["SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE","49"],
    ["SPORTRADAR_REGULAR_MAX_CALLS_PER_CYCLE","47"],
    ["SPORTRADAR_REGULAR_REVALIDATION_MAX_CALLS_PER_30_DAYS","121"]
  ]) {
    assert.throws(
      () => loadRegularV1Config({ ...enabledEnv, [name]:value }),
      new RegExp(name)
    );
  }
});

test("Regular v1 retries an incomplete first snapshot after worker restart and throttles successful snapshots for 72 hours", () => {
  const now=Date.parse("2026-12-11T12:00:00.000Z");
  const interval=72*60*60*1000;
  for (let offset=0;offset<=3;offset+=1) {
    assert.equal(shouldRefreshRegularV1Date(offset,now,0,0),true);
    assert.equal(shouldRefreshRegularV1Date(offset,now,0,now-1),true);
    assert.equal(shouldRefreshRegularV1Date(offset,now,now-1,now-1),false);
    assert.equal(shouldRefreshRegularV1Date(offset,now,now-interval,0),true);
    assert.equal(shouldRefreshRegularV1Date(offset,now,now-interval+1,0),false);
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

test("Regular v1 event markets client uses the documented markets.json endpoint", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requestedUrl="";
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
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
  },{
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
    "https://api.sportradar.com/oddscomparison-rowt1/en/eu/sports/sr:sport:1/2026-12-11/schedule.json?start=0&limit=100");
});

test("Regular v1 does not retry HTTP 429 and applies the shared provider cooldown once", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let requests=0,beforeRequests=0,cooldowns=0;
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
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
  },{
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

test("Regular v1 quota reservations use isolated keys and stop at the HT revalidation reserve", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let args=null;
  const redis={eval:async(_script,values)=>{args=values;return [2,200,80,80,120];}};
  await assert.rejects(
    reserveRegularV1Call(redis,config,Date.parse("2026-12-11T00:00:00Z"),{purpose:"bet"}),
    error=>error.code==="REGULAR_V1_BET_REVALIDATION_QUOTA_EXHAUSTED"
  );
  assert.deepEqual(args.keys,[
    __regularV1Quota.ALL_KEY,__regularV1Quota.BASELINE_KEY,
    __regularV1Quota.WORKER_KEY,__regularV1Quota.BET_KEY
  ]);
  assert.deepEqual(args.arguments.slice(3,6),["1000","800","160"]);
  assert.equal(args.arguments[7],"480");
});


test("Regular v1 quota reports provider usage separately from its 800-call internal managed budget", async () => {
  const config=loadRegularV1Config({ ...enabledEnv, SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"200" });
  const redis={eval:async(script,values)=>{
    assert.equal(script,__regularV1Quota.USAGE_SCRIPT);
    assert.equal(values.keys[0],__regularV1Quota.ALL_KEY);
    return [220,20,15,5];
  }};
  const usage=await getRegularV1QuotaUsage(redis,config,Date.parse("2026-12-11T00:00:00Z"));
  assert.deepEqual(usage,{
    used:220,remaining:780,limit:1000,
    managedUsed:20,managedRemaining:780,managedLimit:800,
    workerUsed:15,workerRemaining:465,workerLimit:480,
    betUsed:5,betRemaining:155,betLimit:160
  });
});

test("Regular v1 persistence deactivates only namespaced HT rows", async () => {
  const events=normalizeRegularV1DailySchedule(
    payload,"sr:sport:1","2026-12-12","2026-12-11T02:31:20.000Z"
  );
  const statements=[];
  const transaction=async callback=>callback({
    query:async(sql,params)=> {
      statements.push({sql:String(sql),params});
      if (String(sql).includes("to_regprocedure")) return {rows:[{available:false}],rowCount:1};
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
  assert.equal(event.markets[0].live,true);
});

test("Regular v1 rejects malformed replaced_by IDs instead of dropping the replacement", () => {
  const malformed = structuredClone(payload);
  malformed.sport_events[0].sport_event.replaced_by = "unknown-event-id";
  assert.throws(
    () => normalizeRegularV1DailySchedule(malformed,"sr:sport:1","2026-12-12"),
    /SPORTRADAR_REGULAR_V1_REPLACED_BY_INVALID/
  );
});

test("Regular v1 synchronous ticket revalidation accepts only exact, recent provider prices", async () => {
  const { verifyRegularV1BetPrice } = await import("../src/sportsbook-next/betting-service.js");
  const nowMs = Date.parse("2026-12-11T02:31:30.000Z");
  const providerPayload = {
    generated_at:"2026-12-11T02:31:15.000Z",
    sport_event:payload.sport_events[0].sport_event,
    markets:structuredClone(payload.sport_events[0].markets)
  };
  providerPayload.markets[0].last_updated = null;
  const leg = {
    providerEventId:"sr:sport_event:77367786",
    providerMarketKey:"regular-v1:102|1x2_half_time",
    providerBookId:"sr:book:6",
    providerSelectionKey:"field:3|home",
    expectedOdds:"2.950",
    expectedOddsMicros:2950000n
  };
  const storedRow = {
    scheduled_at:"2026-12-12T12:00:00.000Z",
    provider_market_id:"102",
    market_payload:{specifiers:""},
    field_id:"3",
    outcome_type:"home",
    odds_decimal:"2.950"
  };
  const verified=verifyRegularV1BetPrice(providerPayload,leg,storedRow,nowMs);
  assert.equal(verified.odds,"2.95");
  assert.equal(verified.providerGeneratedAt,"2026-12-11T02:31:15.000Z");
  assert.equal(verified.providerTimestampSource,"response.generated_at");

  const noGeneratedAt = structuredClone(providerPayload);
  delete noGeneratedAt.generated_at;
  noGeneratedAt.markets[0].last_updated = "2026-12-11T02:31:00.000Z";
  assert.throws(
    () => verifyRegularV1BetPrice(noGeneratedAt,leg,storedRow,nowMs),
    error => error.code==="SPORTSBOOK_REGULAR_V1_DATA_STALE"
  );

  const stale = structuredClone(providerPayload);
  stale.generated_at="2026-12-11T02:29:29.000Z";
  assert.throws(
    () => verifyRegularV1BetPrice(stale,leg,storedRow,nowMs),
    error => error.code==="SPORTSBOOK_REGULAR_V1_DATA_STALE"
  );

  const changedOdds = structuredClone(providerPayload);
  changedOdds.markets[0].books[0].outcomes[0].odds="2.960";
  assert.throws(
    () => verifyRegularV1BetPrice(changedOdds,leg,storedRow,nowMs),
    error => error.code==="SPORTSBOOK_PRICE_CHANGED"
  );

  for (const removed of [
    value=>{value.markets[0].removed=true;},
    value=>{value.markets[0].books[0].outcomes[0].removed=true;}
  ]) {
    const removedPayload=structuredClone(providerPayload);
    removed(removedPayload);
    assert.throws(()=>verifyRegularV1BetPrice(removedPayload,leg,storedRow,nowMs));
  }
});



test("Regular v1 duplicate pagination diagnostics identify both page positions and event ID", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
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
  },{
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
  },{
    beforeRequest:async()=>{},
    fetchImpl:async()=>({
      ok:true,status:200,headers:{get:()=>null},
      json:async()=>({sport_events:Array.from({length:100},(_,i)=>({sport_event:{id:"sr:sport_event:"+i},markets:[]}))})
    })
  });
  const capped=await cappedClient.getAllRegularDailySchedule("sr:sport:1","2026-12-11",{pageSize:100,maxPages:1});
  assert.equal(capped.pagination.complete,false);
});

test("Regular v1 ignores malformed last_updated when generated_at is recent", async () => {
  const { verifyRegularV1BetPrice } = await import("../src/sportsbook-next/betting-service.js");
  const nowMs=Date.parse("2026-12-11T02:31:30.000Z");
  const malformed= {
    generated_at:"2026-12-11T02:31:25.000Z",
    sport_event:payload.sport_events[0].sport_event,
    markets:structuredClone(payload.sport_events[0].markets)
  };
  malformed.markets[0].last_updated="not-a-timestamp";
  const leg={
    providerEventId:"sr:sport_event:77367786",
    providerMarketKey:"regular-v1:102|1x2_half_time",
    providerBookId:"sr:book:6",
    providerSelectionKey:"field:3|home",
    expectedOdds:"2.950",expectedOddsMicros:2950000n
  };
  const stored={
    scheduled_at:"2026-12-12T12:00:00.000Z",
    field_id:"3",outcome_type:"home",odds_decimal:"2.950"
  };
  const verified=verifyRegularV1BetPrice(malformed,leg,stored,nowMs);
  assert.equal(verified.odds,"2.95");
  assert.equal(verified.providerGeneratedAt,"2026-12-11T02:31:25.000Z");
  assert.equal(verified.providerTimestampSource,"response.generated_at");
  for (const invalidTimestamp of [undefined,"not-a-timestamp","2026-12-11T02:32:31.000Z"]) {
    const invalid=structuredClone(malformed);
    if(invalidTimestamp===undefined)delete invalid.generated_at;
    else invalid.generated_at=invalidTimestamp;
    assert.throws(
      ()=>verifyRegularV1BetPrice(invalid,leg,stored,nowMs),
      error=>error.code==="SPORTSBOOK_REGULAR_V1_DATA_STALE"
    );
  }
});

test("V2 snapshot reconciliation explicitly excludes Regular v1 market and price rows", async () => {
  const { readFile }=await import("node:fs/promises");
  const { fileURLToPath }=await import("node:url");
  const path=fileURLToPath(new URL("../src/sportsbook-next/repository.js",import.meta.url));
  const source=await readFile(path,"utf8");
  assert.match(source,/UPDATE sportsbook_v2_markets SET is_active=FALSE WHERE provider_event_id=\$1 AND provider_market_key NOT LIKE 'regular-v1:%'/);
  assert.match(source,/UPDATE sportsbook_v2_prices SET is_active=FALSE WHERE provider_event_id=\$1 AND provider_market_key NOT LIKE 'regular-v1:%'/);
  assert.match(source,/m\.provider_market_key NOT LIKE 'regular-v1:%'/);
  assert.match(source,/p\.provider_market_key NOT LIKE 'regular-v1:%'/);
});

test("the existing worker supervisor keeps Regular v1 as an independent opt-in child", async () => {
  const { readFile }=await import("node:fs/promises");
  const { fileURLToPath }=await import("node:url");
  const path=fileURLToPath(new URL("../src/sportsbook-next/worker-supervisor.js",import.meta.url));
  const source=await readFile(path,"utf8");
  assert.match(source,/name: "regular-v1-ht"/);
  assert.match(source,/SPORTRADAR_REGULAR_ENABLED/);
  assert.match(source,/regular-v1-worker\.js/);
});


test("Regular v1 quota baseline is retained until its original rolling 30-day window expires", () => {
  assert.match(__regularV1Quota.RESERVE_SCRIPT,/tonumber\(baselineAt\) < cutoff/);
  assert.doesNotMatch(__regularV1Quota.RESERVE_SCRIPT,/EXPIRE', KEYS\[2\]/);
  assert.match(__regularV1Quota.RESERVE_SCRIPT,/local providerUsed = tonumber\(baselineCount\) \+ redis.call\('ZCARD', KEYS\[1\]\)/);
  assert.match(__regularV1Quota.RESERVE_SCRIPT,/local managedUsed = redis.call\('ZCARD', KEYS\[1\]\)/);
});


test("HT mapping migration adds provider product identity without destructive ticket migration", async () => {
  const {readFile}=await import("node:fs/promises");
  const {fileURLToPath}=await import("node:url");
  const path=fileURLToPath(new URL("../migrations/059_sportsbook_regular_v1_ht_1x2_mapping.sql",import.meta.url));
  const sql=await readFile(path,"utf8");
  assert.match(sql,/ALTER TABLE sportsbook_v2_ticket_legs\s+ADD COLUMN IF NOT EXISTS provider_product TEXT/i);
  assert.doesNotMatch(sql,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});


test("Regular v1 usage script initializes and rolls the baseline like the reservation script", () => {
  assert.match(__regularV1Quota.USAGE_SCRIPT,/HSET', KEYS\[2\], 'count', ARGV\[3\], 'captured_at', now/);
  assert.match(__regularV1Quota.USAGE_SCRIPT,/HSET', KEYS\[2\], 'count', 0, 'captured_at', now/);
  assert.match(__regularV1Quota.USAGE_SCRIPT,/tonumber\(baselineAt\) < cutoff/);
});


test("Regular v1 pagination completes exact full-page totals from documented response headers", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const offsets=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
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


test("Regular v1 probes XML once when a JSON page count disagrees with X-Result", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const attempts=[];
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
    beforeRequest:async()=>{},
    fetchImpl:async url=>{
      const parsed=new URL(String(url));
      const start=Number(parsed.searchParams.get("start"));
      const format=parsed.pathname.endsWith(".xml")?"xml":"json";
      attempts.push({start,format});
      const headers={get:name=>{
        if(name==="x-offset")return String(start);
        if(name==="x-result")return "99";
        if(name==="x-max-results")return "1114";
        if(name==="content-type")return format==="xml"?"application/xml":"application/json";
        return null;
      }};
      if(format==="xml"){
        const rows=Array.from({length:99},(_,i)=>'<sport_event id="sr:match:'+(start+i)+'"/>').join("");
        return {ok:true,status:200,headers,text:async()=>'<schedule>'+rows+'</schedule>'};
      }
      const count=start===0?99:98;
      const rows=Array.from({length:count},(_,i)=>({sport_event:{id:"sr:sport_event:"+(start+i)},markets:[]}));
      return {ok:true,status:200,headers,json:async()=>({sport_events:rows})};
    }
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:99,maxPages:12}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_COUNT_MISMATCH" &&
      error.offset===99 && error.pageEventCount===98 && error.resultHeader===99 &&
      error.xmlProbeOnly===true && error.xmlProbe.xmlEventCount===99 &&
      error.xmlProbe.requestStart===98 && error.xmlProbe.offsetHeader===98 &&
      error.xmlProbe.priorLastEventId==="sr:sport_event:98" &&
      error.xmlProbe.xmlBoundaryIds.first==="sr:match:98" &&
      error.xmlProbe.resultHeader===99
  );
  assert.deepEqual(attempts,[
    {start:0,format:"json"},
    {start:99,format:"json"},
    {start:98,format:"xml"}
  ]);
});

test("Regular v1 rejects a short page before the advertised pagination total", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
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


test("Regular v1 pagination mismatch exposes only numeric diagnostics", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const client=new SportradarClient({
    apiKey:"test-key",regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:800,initialCallsUsed30Days:0,requestTimeoutMs:1000
  },{
    beforeRequest:async()=>{},
    fetchImpl:async()=>({
      ok:true,status:200,
      headers:{get:name=>{
        if(name==="x-offset")return "0";
        if(name==="x-result")return "100";
        if(name==="x-max-results")return "1036";
        return null;
      }},
      json:async()=>({sport_events:Array.from({length:98},(_,i)=>({
        sport_event:{id:"sr:sport_event:"+(100+i)},markets:[]
      }))})
    })
  });
  await assert.rejects(
    client.getAllRegularDailySchedule("sr:sport:1","2026-12-12",{pageSize:100,maxPages:12}),
    error=>error.code==="SPORTRADAR_REGULAR_PAGINATION_COUNT_MISMATCH" &&
      error.offset===0 && error.limit===100 && error.pageEventCount===98 &&
      error.resultHeader===100 && error.maxResultsHeader===1036
  );
});

test("Regular v1 accepts missing last_updated when generated_at is within 120 seconds", async () => {
  const { verifyRegularV1BetPrice } = await import("../src/sportsbook-next/betting-service.js");
  const nowMs=Date.parse("2026-12-11T02:31:30.000Z");
  const payloadWithoutMarketTime={
    generated_at:"2026-12-11T02:31:25.000Z",
    sport_event:payload.sport_events[0].sport_event,
    markets:structuredClone(payload.sport_events[0].markets)
  };
  const leg={
    providerEventId:"sr:sport_event:77367786",
    providerMarketKey:"regular-v1:102|1x2_half_time",
    providerBookId:"sr:book:6",
    providerSelectionKey:"field:3|home",
    expectedOdds:"2.950",expectedOddsMicros:2950000n
  };
  const stored={scheduled_at:"2026-12-12T12:00:00.000Z",field_id:"3",outcome_type:"home",odds_decimal:"2.950"};
  const verified=verifyRegularV1BetPrice(payloadWithoutMarketTime,leg,stored,nowMs);
  assert.equal(verified.odds,"2.95");
  const stale=structuredClone(payloadWithoutMarketTime);
  stale.generated_at="2026-12-11T02:29:29.000Z";
  assert.throws(
    ()=>verifyRegularV1BetPrice(stale,leg,stored,nowMs),
    error=>error.code==="SPORTSBOOK_REGULAR_V1_DATA_STALE"
  );
});

test("concurrent identical Regular v1 ticket validations share one provider result for at most 60 seconds", async () => {
  const { withRegularV1TicketValidationCache } = await import("../src/sportsbook-next/betting-service.js");
  const values=new Map();
  const ttls=[];
  const redis={
    async get(key) {
      const entry=values.get(key);
      if(entry?.expiresAt && entry.expiresAt<=Date.now()) {
        values.delete(key);
        return null;
      }
      return entry?.value ?? null;
    },
    async set(key,value,options={}) {
      if(options.NX && values.has(key)) return null;
      ttls.push(options);
      values.set(key,{
        value,
        expiresAt:options.EX?Date.now()+options.EX*1000:
          options.PX?Date.now()+options.PX:null
      });
      return "OK";
    },
    async eval(_script,{keys,arguments:args}) {
      if(values.get(keys[0])?.value===args[0]) values.delete(keys[0]);
      return 1;
    }
  };
  const now=new Date().toISOString();
  const leg={
    providerEventId:"sr:sport_event:77367786",
    providerMarketKey:"regular-v1:102|1x2_half_time",
    providerBookId:"sr:book:6",
    providerSelectionKey:"field:3|home",
    expectedOddsMicros:2950000n
  };
  const storedRow={
    scheduled_at:"2026-12-12T12:00:00.000Z",
    field_id:"3",outcome_type:"home",odds_decimal:"2.95",mapping_version:1
  };
  let providerCalls=0;
  const validate=async()=>{
    providerCalls+=1;
    await new Promise(resolve=>setTimeout(resolve,25));
    return {odds:"2.95",providerGeneratedAt:now,verifiedAt:new Date().toISOString()};
  };
  const results=await Promise.all([
    withRegularV1TicketValidationCache(redis,leg,storedRow,validate),
    withRegularV1TicketValidationCache(redis,leg,storedRow,validate)
  ]);
  assert.equal(providerCalls,1);
  assert.deepEqual(results[0],results[1]);
  assert.ok(ttls.some(options=>options.EX===60));
  assert.ok(ttls.some(options=>options.NX===true && options.PX>=30_000));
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


test("Regular v1 worker 480-call cap and ticket 160-call reserve are enforced independently", async () => {
  const config=loadRegularV1Config(enabledEnv);
  const sets=new Map();
  const redis={
    async eval(script,{keys,arguments:args}) {
      const [now,cutoff,baseline,providerLimit,managedLimit,betLimit,purpose,workerLimit,requestId]=args;
      const all=sets.get(keys[0]) || new Set();
      const worker=sets.get(keys[2]) || new Set();
      const bets=sets.get(keys[3]) || new Set();
      assert.match(script,/if purpose == 'bet' then redis\.call\('ZADD', KEYS\[4\], now, ARGV\[9\]\) else redis\.call\('ZADD', KEYS\[3\], now, ARGV\[9\]\) end/);
      const providerUsed=Number(baseline)+all.size;
      if(providerUsed>=Number(providerLimit)) return [0,providerUsed,all.size,worker.size,bets.size];
      if(all.size>=Number(managedLimit)) return [3,providerUsed,all.size,worker.size,bets.size];
      if(purpose==="bet" && (Number(betLimit)<1 || bets.size>=Number(betLimit))) {
        return [2,providerUsed,all.size,worker.size,bets.size];
      }
      if(purpose!=="bet" && worker.size>=Number(workerLimit)) {
        return [4,providerUsed,all.size,worker.size,bets.size];
      }
      all.add(requestId);
      if(purpose==="bet") bets.add(requestId); else worker.add(requestId);
      sets.set(keys[0],all); sets.set(keys[2],worker); sets.set(keys[3],bets);
      return [1,providerUsed+1,all.size,worker.size,bets.size];
    }
  };
  for(let i=0;i<480;i+=1) {
    await reserveRegularV1Call(redis,config,Date.UTC(2026,11,12)+i,{purpose:"worker"});
  }
  await assert.rejects(
    reserveRegularV1Call(redis,config,Date.UTC(2026,11,13),{purpose:"worker"}),
    error=>error.quotaScope==="worker_internal_30_days" && error.quotaUsed===480 && error.quotaLimit===480
  );
  for(let i=0;i<160;i+=1) {
    await reserveRegularV1Call(redis,config,Date.UTC(2026,11,14)+i,{purpose:"bet"});
  }
  await assert.rejects(
    reserveRegularV1Call(redis,config,Date.UTC(2026,11,15),{purpose:"bet"}),
    error=>error.quotaScope==="bet_revalidation_30_days" && error.quotaUsed===160 && error.quotaLimit===160
  );
  assert.equal(sets.get(__regularV1Quota.WORKER_KEY).size,480);
  assert.equal(sets.get(__regularV1Quota.BET_KEY).size,160);
  assert.equal(sets.get(__regularV1Quota.ALL_KEY).size,640);
});



test("Regular v1 tournament schedule probe makes one quota-guarded read and reports only market coverage metadata", async () => {
  const stored=new Map();
  const redisCalls=[];
  const redis={
    async set(key,value,options) {
      redisCalls.push({key,value,options});
      if(options?.NX && stored.has(key)) return null;
      stored.set(key,value);
      return "OK";
    }
  };
  const logs=[];
  const logger={
    info:(message,details)=>logs.push({level:"info",message,details}),
    warn:(message,details)=>logs.push({level:"warn",message,details})
  };
  let providerCalls=0;
  const client={
    async getRegularTournamentSchedule(tournamentId,options) {
      providerCalls+=1;
      assert.equal(tournamentId,"sr:tournament:27092");
      assert.deepEqual(options,{start:0,limit:100});
      return {
        generated_at:"2026-12-12T00:00:00Z",
        sport_events:[
          {
            id:"sr:match:77367786",scheduled:"2026-12-12T12:00:00Z",
            markets:[
              {odds_type_id:102,name:"1x2_half_time",books:[
                {id:"sr:book:6",outcomes:[{type:"home",odds:"1.95"},{type:"draw",odds:"3.10"},{type:"away",odds:"4.00"}]}
              ]},
              {odds_type_id:2,name:"3way",books:[]}
            ]
          },
          {
            sport_event:{id:"sr:match:77367787",scheduled:"2026-12-12T13:00:00Z"},
            markets:[{odds_type_id:102,name:"1x2_half_time",books:[{id:"sr:book:7",outcomes:[]}]}]
          },
          {id:"sr:match:77367788",markets:[{odds_type_id:2,name:"3way",books:[]}]}
        ]
      };
    }
  };
  const first=await runRegularV1TournamentScheduleProbe({
    redisClient:redis,client,logger,tournamentId:"sr:tournament:27092",now:Date.parse("2026-12-12T00:00:00Z")
  });
  const second=await runRegularV1TournamentScheduleProbe({
    redisClient:redis,client,logger,tournamentId:"sr:tournament:27092",now:Date.parse("2026-12-12T00:01:00Z")
  });
  assert.equal(providerCalls,1);
  assert.equal(first.completeProbe,true);
  assert.equal(first.returnedEvents,3);
  assert.equal(first.htMarketCount,2);
  assert.equal(first.htEvents,2);
  assert.equal(first.htBookCount,2);
  assert.equal(first.firstEventId,"sr:match:77367786");
  assert.equal(second.skipped,"already_attempted");
  assert.equal(redisCalls.length,2);
  assert.equal(redisCalls[0].key,__regularV1TournamentProbe.PROBE_KEY_PREFIX+"sr:tournament:27092");
  assert.deepEqual(redisCalls[0].options,{NX:true,EX:__regularV1TournamentProbe.PROBE_TTL_SECONDS});
  assert.equal(logs.filter(item=>item.level==="info").length,1);
  assert.equal(JSON.stringify(logs).includes('"1.95"'),false);
});

test("Regular v1 tournament schedule probe is disabled by default and rejects malformed IDs before requests", async () => {
  let providerCalls=0,redisCalls=0;
  const redis={async set(){redisCalls+=1;return "OK";}};
  const client={async getRegularTournamentSchedule(){providerCalls+=1;return {sport_events:[]};}};
  const logs=[];
  const logger={info:(message,details)=>logs.push({level:"info",message,details}),warn:(message,details)=>logs.push({level:"warn",message,details})};
  assert.deepEqual(await runRegularV1TournamentScheduleProbe({redisClient:redis,client,logger}),{skipped:"not_configured"});
  assert.deepEqual(await runRegularV1TournamentScheduleProbe({redisClient:redis,client,logger,tournamentId:"sr:tournament:bad"}),{skipped:"invalid_tournament_id"});
  assert.equal(providerCalls,0);
  assert.equal(redisCalls,0);
  assert.equal(logs.length,1);
});

test("Regular v1 worker runs the one-time tournament probe only when an explicit tournament ID is configured", async () => {
  const { readFile }=await import("node:fs/promises");
  const path=fileURLToPath(new URL("../src/sportsbook-next/regular-v1-worker.js",import.meta.url));
  const source=await readFile(path,"utf8");
  assert.match(source,/SPORTRADAR_REGULAR_TOURNAMENT_PROBE_ID/);
  assert.match(source,/runRegularV1TournamentScheduleProbe\(/);
  assert.match(source,/runRegularV1TournamentScheduleProbe\(\{[\s\S]*?redisClient:redis,client,tournamentId:tournamentProbeId,logger/);
});

test("Regular v1 ticket lookup restores the persisted outcome field ID before live revalidation", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../src/sportsbook-next/betting-service.js", import.meta.url));
  const source = await readFile(path, "utf8");
  const loader = source.slice(
    source.indexOf("async function loadBettablePrice"),
    source.indexOf("export function verifyRegularV1BetPrice")
  );
  assert.match(loader, /AS field_id/);
  assert.match(loader, /p\.provider_selection_key ~ '\^field:\[0-9\]\+\[\|\]\[a-z\]\+\$'/);
  assert.match(loader, /split_part\(split_part\(p\.provider_selection_key,'\|',1\),':',2\)/);
});
