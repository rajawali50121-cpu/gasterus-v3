import test from "node:test";
import assert from "node:assert/strict";
import { buildMarketCleanupPlan, suspendStaleModelMarkets } from "../src/sportsbook-next/market-cleanup.js";

test("market cleanup uses exact event, market, period and dynamic line identities",()=>{
  const plan=buildMarketCleanupPlan([
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.25}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.75}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_1X2_3WAY",periodCode:"HT",lineValue:null}}
  ],["sr:sport_event:1","sr:sport_event:2"]);
  assert.deepEqual(plan.eventIds,["sr:sport_event:1","sr:sport_event:2"]);
  assert.equal(plan.expectedMarkets.length,3);
  assert.deepEqual(plan.expectedMarkets.map(x=>x.line_value),[null,-0.25,2.75]);
});

test("market cleanup rejects malformed market identities",()=>{
  assert.throws(()=>buildMarketCleanupPlan([
    {eventId:"",market:{marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",lineValue:null}}
  ]),{code:"INVALID_MARKET_CLEANUP_IDENTITY"});
});

test("market cleanup sends all fixture ids and exact expected identities to SQL",async()=>{
  let captured;
  const result=await suspendStaleModelMarkets(async(sql,params)=>{
    captured={sql,params};
    return {rows:[{suspended_markets:2,suspended_selections:4}]};
  },[
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",lineValue:null}}
  ],["sr:sport_event:1","sr:sport_event:2"]);
  assert.deepEqual(captured.params[0],["sr:sport_event:1","sr:sport_event:2"]);
  assert.equal(JSON.parse(captured.params[1]).length,1);
  assert.match(captured.sql,/NOT EXISTS/);
  assert.deepEqual(result,{expectedMainMarkets:1,suspendedMarkets:2,suspendedSelections:4});
});


test("global safety sweep suspends expired or stale MODEL markets without fixture ids",async()=>{
  let captured;
  const result=await (await import("../src/sportsbook-next/market-cleanup.js")).suspendExpiredOrStaleModelMarkets(async(sql,params)=>{
    captured={sql,params};
    return {rows:[{suspended_markets:62,suspended_selections:124}]};
  });
  assert.equal(captured.params,undefined);
  assert.match(captured.sql,/m\.odds_expires_at IS NULL/);
  assert.match(captured.sql,/m\.odds_expires_at <= now\(\)/);
  assert.match(captured.sql,/provider_generated_at > now\(\)-interval '900 seconds'/);
  assert.match(captured.sql,/snapshot_at > now\(\)-interval '900 seconds'/);
  assert.match(captured.sql,/closed_selections/);
  assert.match(captured.sql,/odds_origin='MODEL' AND status='SUSPENDED'/);
  assert.deepEqual(result,{suspendedMarkets:62,suspendedSelections:124});
});
