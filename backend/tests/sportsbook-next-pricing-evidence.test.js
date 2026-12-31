import test from "node:test";
import assert from "node:assert/strict";
import { normalizePricingEvidence, validateLine } from "../src/sportsbook-next/internal-market-service.js";

function evidence(marketCode,lineValue){
  const now=Date.now();
  return {
    source:"GASTERUS_INTERNAL_CALIBRATION",
    competitionId:"sr:competition:17",
    providerEventId:"sr:sport_event:12345",
    marketCode,
    periodCode:"FT",
    lineValue,
    sampleSize:240,
    brierSkillScore:0.04,
    logLossSkillScore:0.03,
    ece:0.04,
    evaluatedAt:new Date(now-1000).toISOString(),
    validUntil:new Date(now+60*60_000).toISOString(),
    modelVersion:"elo-poisson-v1"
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

test("normalizePricingEvidence accepts only internally calibrated FT 1X2 and OU 2.5 contracts",()=>{
  const oneXTwo=normalizePricingEvidence(evidence("SOCCER_1X2_3WAY",null),"RISK_ENGINE");
  assert.equal(oneXTwo.lineValue,null);
  assert.equal(oneXTwo.marketCode,"SOCCER_1X2_3WAY");
  const totals=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",2.5),"RISK_ENGINE");
  assert.equal(totals.lineValue,2.5);
  assert.equal(typeof totals.lineValue,"number");
  assert.equal(totals.source,"GASTERUS_INTERNAL_CALIBRATION");
  assert.equal(totals.sampleSize,240);
});

test("normalizePricingEvidence rejects non-calibrated lines, periods, markets and weak evidence",()=>{
  for(const [marketCode,lineValue] of [
    ["SOCCER_ASIAN_HANDICAP_2WAY",0],
    ["SOCCER_TOTALS_2WAY",2.25],
    ["SOCCER_TOTALS_2WAY",2.75],
    ["SOCCER_TOTALS_2WAY",true],
    ["SOCCER_TOTALS_2WAY",undefined]
  ]) {
    assert.throws(()=>normalizePricingEvidence(evidence(marketCode,lineValue),"RISK_ENGINE"));
  }
  const lowSample={...evidence("SOCCER_1X2_3WAY",null),sampleSize:199};
  assert.throws(()=>normalizePricingEvidence(lowSample,"RISK_ENGINE"),error=>error.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
  const negativeSkill={...evidence("SOCCER_1X2_3WAY",null),brierSkillScore:-0.01};
  assert.throws(()=>normalizePricingEvidence(negativeSkill,"RISK_ENGINE"),error=>error.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
  const highEce={...evidence("SOCCER_1X2_3WAY",null),ece:0.081};
  assert.throws(()=>normalizePricingEvidence(highEce,"RISK_ENGINE"),error=>error.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
  assert.throws(()=>normalizePricingEvidence(evidence("SOCCER_1X2_3WAY",null),"OWNER"),error=>error.code==="INTERNAL_PRICING_EVIDENCE_INVALID");
});
