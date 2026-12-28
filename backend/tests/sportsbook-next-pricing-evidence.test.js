import test from "node:test";
import assert from "node:assert/strict";
import { normalizePricingEvidence, validateLine } from "../src/sportsbook-next/internal-market-service.js";

function evidence(marketCode,lineValue){
  const now=Date.now();
  return {
    source:"ODDS_COMPARISON_REGULAR_V1",
    providerEventId:"sr:sport_event:12345",
    marketCode,
    periodCode:"FT",
    lineValue,
    maxProbabilityDelta:0.01,
    sourceUpdatedAt:new Date(now-1000).toISOString(),
    validUntil:new Date(now+60_000).toISOString(),
    bookCount:1,
    modelBlendBps:0,
    providerMarketKeys:["regular-v1:test"]
  };
}

test("pricing evidence accepts O/U totals above four goals and rejects out-of-range AH",()=>{
  const totals=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",5.5),"RISK_ENGINE");
  assert.equal(totals.lineValue,5.5);
  assert.equal(validateLine("SOCCER_TOTALS_2WAY",5.5),"5.5000");
  assert.throws(
    ()=>validateLine("SOCCER_ASIAN_HANDICAP_2WAY",4.25),
    error=>error.code==="INTERNAL_LINE_INVALID"
  );
  assert.throws(
    ()=>validateLine("SOCCER_TOTALS_2WAY",true),
    error=>error.code==="INTERNAL_LINE_INVALID"
  );
  assert.throws(
    ()=>normalizePricingEvidence(evidence("SOCCER_ASIAN_HANDICAP_2WAY",4.25),"RISK_ENGINE"),
    error=>error.code==="INTERNAL_PRICING_EVIDENCE_IDENTITY_INVALID"
  );
  assert.throws(
    ()=>normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",true),"RISK_ENGINE"),
    error=>error.code==="INTERNAL_PRICING_EVIDENCE_IDENTITY_INVALID"
  );
});
