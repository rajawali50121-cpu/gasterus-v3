import test from "node:test";
import assert from "node:assert/strict";
import {
 normalizePricingEvidence,validateLine,validateMarketPublication
} from "../src/sportsbook-next/internal-market-service.js";
import {
 AH_INDEPENDENCE_METHOD,INTERNAL_CALIBRATION_MODEL_VERSION,
 buildInternalModelCalibrationEvidence,evaluateMarketPublicationGate
} from "../src/sportsbook-next/market-publication-gate.js";

const provenance={
 status:"VERIFIED",strictOutOfSample:true,
 datasetFingerprint:"sha256:"+"a".repeat(64),
 predictionFingerprint:"sha256:"+"b".repeat(64),
 modelFingerprint:"sha256:"+"c".repeat(64),
 trainingDataCutoff:new Date(Date.now()-86400000).toISOString(),
 evaluatedAt:new Date(Date.now()-3600000).toISOString()
};
function evidence(marketCode,lineValue){
 const now=Date.now();
 return {
  source:"GASTERUS_INTERNAL_CALIBRATION",competitionId:"sr:competition:17",
  providerEventId:"sr:sport_event:12345",marketCode,periodCode:"FT",lineValue,
  sampleSize:240,brierSkillScore:0.04,logLossSkillScore:0.03,
  brierSkillLower:0.01,logLossSkillLower:0.01,confidenceLevel:0.95,
  bootstrapReplicates:2000,ece:0.04,
  independenceMethod:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?AH_INDEPENDENCE_METHOD:null,
  evaluatedAt:new Date(now-1000).toISOString(),validUntil:new Date(now+60*60_000).toISOString(),
  modelVersion:INTERNAL_CALIBRATION_MODEL_VERSION,
  ...(marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?{
   provenanceStatus:"VERIFIED",datasetFingerprint:provenance.datasetFingerprint,
   predictionFingerprint:provenance.predictionFingerprint,modelFingerprint:provenance.modelFingerprint
  }:{})
 };
}
function ahReport({line=-0.75,sample=240,brierLower=0.01,logLossLower=0.01,ece=0.04,withProvenance=true}={}){
 const key=Number(line).toFixed(2);
 return {
  ...(withProvenance?{ahPredictionProvenance:provenance}:{}),
  asianHandicapByLine:{byLine:{[key]:{
   metrics:{sample,brierSkillScore:0.04,logLossSkillScore:0.03},
   calibration:{ece},
   confidenceInterval:{status:"computed",confidenceLevel:0.95,replicates:2000,
    brierSkillScore:{lower:brierLower,upper:0.08},
    logLossSkillScore:{lower:logLossLower,upper:0.07}}
  }}}
 };
}

test("validateLine preserves its string-or-null API and four-decimal output",()=>{
 assert.equal(validateLine("SOCCER_1X2_3WAY",null),null);
 assert.equal(validateLine("SOCCER_1X2_3WAY",undefined),null);
 assert.equal(validateLine("SOCCER_1X2_3WAY",""),null);
 assert.equal(validateLine("SOCCER_TOTALS_2WAY",5.5),"5.5000");
 assert.equal(validateLine("SOCCER_ASIAN_HANDICAP_2WAY",-4),"-4.0000");
 assert.equal(validateLine("SOCCER_ASIAN_HANDICAP_2WAY",4),"4.0000");
 assert.equal(validateLine("SOCCER_TOTALS_2WAY",20),"20.0000");
});
test("validateLine rejects off-grid, out-of-range and imprecise inputs",()=>{
 for(const [marketCode,value] of [
  ["SOCCER_ASIAN_HANDICAP_2WAY",4.25],["SOCCER_ASIAN_HANDICAP_2WAY",-4.25],
  ["SOCCER_TOTALS_2WAY",20.25],["SOCCER_TOTALS_2WAY",-20.25],
  ["SOCCER_TOTALS_2WAY","2.2501"],["SOCCER_TOTALS_2WAY",0.1+0.2],
  ["SOCCER_TOTALS_2WAY",null],["SOCCER_TOTALS_2WAY",true]
 ])assert.throws(()=>validateLine(marketCode,value),e=>e.code==="INTERNAL_LINE_INVALID");
});
test("pricing evidence normalization accepts internally calibrated 1X2, O/U 2.5 and AH -0.75",()=>{
 const one=normalizePricingEvidence(evidence("SOCCER_1X2_3WAY",null),"RISK_ENGINE");
 assert.equal(one.lineValue,null);assert.equal(one.modelVersion,INTERNAL_CALIBRATION_MODEL_VERSION);
 const ou=normalizePricingEvidence(evidence("SOCCER_TOTALS_2WAY",2.5),"RISK_ENGINE");
 assert.equal(ou.lineValue,2.5);assert.equal(ou.sampleSize,240);assert.equal(ou.bootstrapReplicates,2000);
 const ah=normalizePricingEvidence(evidence("SOCCER_ASIAN_HANDICAP_2WAY",-0.75),"RISK_ENGINE");
 assert.equal(ah.lineValue,-0.75);assert.equal(ah.independenceMethod,AH_INDEPENDENCE_METHOD);
});
test("pricing evidence rejects unsupported AH line, missing independent benchmark and weak evidence",()=>{
 for(const [marketCode,lineValue] of [
  ["SOCCER_ASIAN_HANDICAP_2WAY",4.25],["SOCCER_ASIAN_HANDICAP_2WAY",-4.25],
  ["SOCCER_TOTALS_2WAY",2.25],["SOCCER_TOTALS_2WAY",2.75],
  ["SOCCER_TOTALS_2WAY",true],["SOCCER_TOTALS_2WAY",undefined]
 ])assert.throws(()=>normalizePricingEvidence(evidence(marketCode,lineValue),"RISK_ENGINE"));
 const noMethod={...evidence("SOCCER_ASIAN_HANDICAP_2WAY",-0.75),independenceMethod:null};
 assert.throws(()=>normalizePricingEvidence(noMethod,"RISK_ENGINE"),
  e=>e.code==="INTERNAL_AH_INDEPENDENCE_EVIDENCE_INVALID");
 const lowSample={...evidence("SOCCER_1X2_3WAY",null),sampleSize:199};
 assert.throws(()=>normalizePricingEvidence(lowSample,"RISK_ENGINE"),e=>e.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
 const negativeSkill={...evidence("SOCCER_1X2_3WAY",null),brierSkillScore:-0.01};
 assert.throws(()=>normalizePricingEvidence(negativeSkill,"RISK_ENGINE"),e=>e.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
 const noPositiveLower={...evidence("SOCCER_1X2_3WAY",null),logLossSkillLower:0};
 assert.throws(()=>normalizePricingEvidence(noPositiveLower,"RISK_ENGINE"),e=>e.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
 const highEce={...evidence("SOCCER_1X2_3WAY",null),ece:0.081};
 assert.throws(()=>normalizePricingEvidence(highEce,"RISK_ENGINE"),e=>e.code==="INTERNAL_MODEL_CALIBRATION_NOT_MET");
 assert.throws(()=>normalizePricingEvidence(evidence("SOCCER_1X2_3WAY",null),"OWNER"),
  e=>e.code==="INTERNAL_PRICING_EVIDENCE_INVALID");
});
test("AH evidence fails closed without verified prediction provenance",()=>{
 const built=buildInternalModelCalibrationEvidence({
  report:ahReport({withProvenance:false}),providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75
 });
 assert.equal(built,null);
 const noFingerprint={...evidence("SOCCER_ASIAN_HANDICAP_2WAY",-0.75),predictionFingerprint:null};
 assert.throws(()=>normalizePricingEvidence(noFingerprint,"RISK_ENGINE"),
  e=>e.code==="INTERNAL_AH_INDEPENDENCE_EVIDENCE_INVALID");
});
test("AH -0.75 evidence is created only from strict OOS empirical baseline with positive 95% lower bounds",()=>{
 const now=Date.now();
 const built=buildInternalModelCalibrationEvidence({
  report:ahReport(),providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.75,now
 });
 assert.ok(built);assert.equal(built.independenceMethod,AH_INDEPENDENCE_METHOD);
 const normalized=normalizePricingEvidence(built,"RISK_ENGINE");
 const gate=validateMarketPublication({
  providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",
  periodCode:"FT",lineValue:-0.75,oddsOrigin:"MODEL"
 },normalized,{publicationEnabled:true,now});
 assert.equal(gate.allowed,true);assert.equal(gate.independenceMethod,AH_INDEPENDENCE_METHOD);
 assert.equal(buildInternalModelCalibrationEvidence({
  report:ahReport({sample:199}),providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75,now
 }),null);
 assert.equal(buildInternalModelCalibrationEvidence({
  report:ahReport({brierLower:0}),providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75,now
 }),null);
 const alternateLine=buildInternalModelCalibrationEvidence({
  report:ahReport({line:-0.25}),providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.25,now
 });
 assert.equal(alternateLine.lineValue,-0.25);
 const alternateNormalized=normalizePricingEvidence(alternateLine,"RISK_ENGINE");
 const alternateGate=validateMarketPublication({
  providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",
  periodCode:"FT",lineValue:-0.25,oddsOrigin:"MODEL"
 },alternateNormalized,{publicationEnabled:true,now});
 assert.equal(alternateGate.allowed,true);
});
test("AH cannot bypass its internal validator and OWNER 1X2 exception remains narrowly scoped",()=>{
 const ownerAh=validateMarketPublication({
  providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",
  periodCode:"FT",lineValue:-0.75,oddsOrigin:"OWNER"
 },null,{publicationEnabled:true});
 assert.equal(ownerAh.allowed,false);
 const ownerOneXTwo=validateMarketPublication({
  providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_1X2_3WAY",
  periodCode:"FT",lineValue:null,oddsOrigin:"OWNER"
 },null,{publicationEnabled:false});
 assert.equal(ownerOneXTwo.allowed,true);
 const wrongLine=evaluateMarketPublicationGate({
  publicationEnabled:true,internalCalibrationEvidence:evidence("SOCCER_ASIAN_HANDICAP_2WAY",-0.75),
  expectedMarket:{providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",lineValue:-0.25}
 });
 assert.equal(wrongLine.allowed,false);
});
