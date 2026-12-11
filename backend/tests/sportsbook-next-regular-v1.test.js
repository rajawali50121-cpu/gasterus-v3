import test from "node:test";
import assert from "node:assert/strict";
import { loadRegularV1Config } from "../src/sportsbook-next/regular-v1-config.js";
import { SportradarClient } from "../src/sportsbook-next/sportradar-client.js";
import {
  normalizeRegularV1DailySchedule,
  normalizeRegularV1SportEventMarkets
} from "../src/sportsbook-next/regular-v1-normalize.js";
import { __regularV1Quota, reserveRegularV1Call } from "../src/sportsbook-next/regular-v1-quota.js";
import { persistRegularV1Snapshot } from "../src/sportsbook-next/regular-v1-repository.js";

const enabledEnv = {
  SPORTRADAR_API_KEY: "test-key",
  SPORTRADAR_ACCESS_LEVEL: "trial",
  SPORTRADAR_REGULAR_ENABLED: "true",
  SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED: "true",
  SPORTRADAR_REGULAR_MAX_CALLS_PER_30_DAYS: "800",
  SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE: "0",
  SPORTRADAR_REGULAR_REVALIDATION_MAX_CALLS_PER_30_DAYS: "120"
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
  assert.equal(config.maxPagesPerDate,2);
  assert.equal(config.betRevalidationCallsPer30Days,120);
  assert.equal(config.minimumWorkerCalls30Days,240);
  assert.equal(config.pollIntervalMs,24*60*60*1000);
});

test("Regular v1 refuses an unconfirmed or underfunded quota baseline", () => {
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv, SPORTRADAR_REGULAR_QUOTA_BASELINE_CONFIRMED:"false"
  }), /baseline is unconfirmed/);
  assert.throws(() => loadRegularV1Config({
    ...enabledEnv, SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE:"500"
  }), /rolling budget is insufficient/);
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
    "https://api.sportradar.com/oddscomparison-rowt1/en/eu/sport_events/sr:sport_event:77367786/markets.json");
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

test("Regular v1 quota reservations use isolated keys and stop at the HT revalidation reserve", async () => {
  const config=loadRegularV1Config(enabledEnv);
  let args=null;
  const redis={eval:async(_script,values)=>{args=values;return [2,200,80,120];}};
  await assert.rejects(
    reserveRegularV1Call(redis,config,Date.parse("2026-12-11T00:00:00Z"),{purpose:"bet"}),
    error=>error.code==="REGULAR_V1_BET_REVALIDATION_QUOTA_EXHAUSTED"
  );
  assert.deepEqual(args.keys,[
    __regularV1Quota.ALL_KEY,__regularV1Quota.BASELINE_KEY,
    __regularV1Quota.WORKER_KEY,__regularV1Quota.BET_KEY
  ]);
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
        ? Array.from({length:100},(_,i)=>({sport_event:{id:"sr:sport_event:"+i},markets:[]}))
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
  assert.deepEqual(result.pagination,{pages:2,received:200,total:200,complete:true});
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
