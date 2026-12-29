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

test("validateLine preserves its string-or-null API and four-decimal output",()=>{
  assert.equal(validateLine("SOCCER_1X2_3WAY",null),null);
  assert.equal(validateLine("SOCCER_1X2_3WAY",undefined),null);
  assert.equal(validateLine("SOCCER_1X2_3WAY",""),null);
  assert.equal(typeof validateLine("SOCCER_TOTALS_2WAY",5.5),"string");
  assert.equal(validateLine("SOCCER_TOTALS_2WAY",5.5),"5.5000");
  assert.equal(validateLine("SOCCER_ASIAN_HANDICAP_2WAY",-4),"-4.0000");
  assert.equal(validateLine("SOCCER_ASIAN_HANDICAP_2WAY",4),"4.0000");
  assert.equal(validateLine("SOCCER_TOTALS_2WAY",-20),"-20.0000");
  assert.equal(validateLine("SOCCER_TOTALS_2WAY",0),"0.0000");
  assert.equal(validateLine("SOCCER_TOTALS_2WAY",20),"20.0000");
});

test("validateLine rejects off-grid, out-of-range and imprecise inputs",()=>{
  for(const [marketCode,value] of [
    ["SOCCER_ASIAN_HANDICAP_2WAY",4.25],
    ["SOCCER_ASIAN_HANDICAP_2WAY",-4.25],
    ["SOCCER_TOTALS_2WAY",20.25],
    ["SOCCER_TOTALS_2WAY",-20.25],
    ["SOCCER_TOTALS_2WAY","2.2501"],
    ["SOCCER_TOTALS_2WAY",0.1+0.2],
    ["SOCCER_TOTALS_2WAY",null],
    ["SOCCER_TOTALS_2WAY",true]
  ]) {
    assert.throws(()=>validateLine(marketCode,value),error=>error.code==="INTERNAL_LINE_INVALID");
  }
});

test("normalizePricingEvidence preserves Number-or-null lineValue and OU parity",()=>{
  const positive=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",5.5),"RISK_ENGINE");
  assert.equal(positive.lineValue,5.5);
  assert.equal(typeof positive.lineValue,"number");
  const negative=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",-0.25),"RISK_ENGINE");
  assert.equal(negative.lineValue,-0.25);
  assert.equal(typeof negative.lineValue,"number");
  const zero=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",0),"RISK_ENGINE");
  assert.equal(zero.lineValue,0);
  assert.equal(typeof zero.lineValue,"number");
  const nullLine=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",null),"RISK_ENGINE");
  assert.equal(nullLine.lineValue,null);
  assert.equal(typeof nullLine.lineValue,"object");
  const boundary=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",20),"RISK_ENGINE");
  assert.equal(boundary.lineValue,20);
});

test("normalizePricingEvidence rejects invalid precision and market boundaries",()=>{
  for(const [marketCode,lineValue] of [
    ["SOCCER_ASIAN_HANDICAP_2WAY",4.25],
    ["SOCCER_ASIAN_HANDICAP_2WAY",-4.25],
    ["SOCCER_TOTALS_2WAY",20.25],
    ["SOCCER_TOTALS_2WAY",-20.25],
    ["SOCCER_TOTALS_2WAY","2.2501"],
    ["SOCCER_TOTALS_2WAY",0.1+0.2],
    ["SOCCER_TOTALS_2WAY",true],
    ["SOCCER_TOTALS_2WAY",undefined]
  ]) {
    assert.throws(()=>normalizePricingEvidence(evidence(marketCode,lineValue),"RISK_ENGINE"),
      error=>error.code==="INTERNAL_PRICING_EVIDENCE_IDENTITY_INVALID");
  }
  assert.throws(
    ()=>normalizePricingEvidence(evidence("SOCCER_ASIAN_HANDICAP_2WAY",4.25),"RISK_ENGINE"),
    error=>error.code==="INTERNAL_PRICING_EVIDENCE_IDENTITY_INVALID"
  );
});
