import test from "node:test";
import assert from "node:assert/strict";
import {
  isExpectedPrematchTransition,
  sanitizeErrorMessage
} from "../src/sportsbook-next/internal-model-publish-errors.js";
import { buildMarketCleanupPlan } from "../src/sportsbook-next/market-cleanup.js";

test("event leaving prematch is classified as a safe market skip",()=>{
  assert.equal(isExpectedPrematchTransition({code:"INTERNAL_EVENT_NOT_PREMATCH"}),true);
  assert.equal(isExpectedPrematchTransition({code:"INTERNAL_BETSTOP_ACTIVE"}),false);
  assert.equal(isExpectedPrematchTransition(new Error("database timeout")),false);
});

test("error sanitization removes line breaks without stripping message characters",()=>{
  assert.equal(sanitizeErrorMessage("connection timeout\r\nretry"),"connection timeout retry");
});


test("market cleanup preserves the model-selected dynamic FT and HT line identities",()=>{
  const plan=buildMarketCleanupPlan([
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",lineValue:null}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_1X2_3WAY",periodCode:"HT",lineValue:null}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.25}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"HT",lineValue:0}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.5}},
    {eventId:"sr:sport_event:1",market:{marketCode:"SOCCER_TOTALS_2WAY",periodCode:"HT",lineValue:1}}
  ]);
  assert.deepEqual(plan.eventIds,["sr:sport_event:1"]);
  assert.equal(plan.expectedMarkets.length,6);
  assert.ok(plan.expectedMarkets.some(row=>row.market_code==="SOCCER_ASIAN_HANDICAP_2WAY"&&row.period_code==="FT"&&row.line_value===-0.25));
  assert.ok(plan.expectedMarkets.some(row=>row.market_code==="SOCCER_ASIAN_HANDICAP_2WAY"&&row.period_code==="HT"&&row.line_value===0));
  assert.ok(plan.expectedMarkets.some(row=>row.market_code==="SOCCER_TOTALS_2WAY"&&row.period_code==="HT"&&row.line_value===1));
});

test("market cleanup deduplicates canonical identities and rejects malformed line values",()=>{
  const task={eventId:"sr:sport_event:2",market:{marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.5}};
  assert.equal(buildMarketCleanupPlan([task,task]).expectedMarkets.length,1);
  assert.throws(()=>buildMarketCleanupPlan([
    {eventId:"sr:sport_event:2",market:{marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:"not-a-line"}}
  ]),{code:"INVALID_MARKET_CLEANUP_IDENTITY"});
});


test("market cleanup still suspends stale markets when cold-start leaves no publishable market tasks",()=>{
  const plan=buildMarketCleanupPlan([],["sr:sport_event:cold-start"]);
  assert.deepEqual(plan.eventIds,["sr:sport_event:cold-start"]);
  assert.deepEqual(plan.expectedMarkets,[]);
});
