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
  assert.deepEqual(plan.expectedMarkets.map(x=>x.line_value),[-0.25,null,2.75]);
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
