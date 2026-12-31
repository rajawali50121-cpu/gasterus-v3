import test from "node:test";import assert from "node:assert/strict";import {buildInternalModelCalibrationEvidence,evaluateMarketPublicationGate} from "../src/sportsbook-next/market-publication-gate.js";
const now=Date.parse("2026-12-26T12:00:00.000Z"),report={confidenceIntervals:{strictOosCalibrated:{fullTimeOneXTwo:{status:"computed",confidenceLevel:0.95,replicates:2000,brierSkillScore:{lower:0.005,upper:0.08},logLossSkillScore:{lower:0.004,upper:0.07}},fullTimeOverUnder25:{status:"computed",confidenceLevel:0.95,replicates:2000,brierSkillScore:{lower:0.003,upper:0.06},logLossSkillScore:{lower:0.002,upper:0.05}}}},metrics:{strictOos:{fullTimeOneXTwo:{sample:240,brierSkillScore:0.04,logLossSkillScore:0.03},fullTimeOverUnder25:{sample:220,brierSkillScore:0.02,logLossSkillScore:0.01}},strictOosCalibrated:{fullTimeOneXTwo:{sample:240,brierSkillScore:0.04,logLossSkillScore:0.03},fullTimeOverUnder25:{sample:220,brierSkillScore:0.02,logLossSkillScore:0.01}}},calibration:{strictOos:{fullTimeOneXTwo:{ece:0.045},fullTimeOverUnder25:{ece:0.06}},strictOosCalibrated:{fullTimeOneXTwo:{ece:0.045},fullTimeOverUnder25:{ece:0.06}}}},expectedMarket={providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",lineValue:null},evidence=()=>buildInternalModelCalibrationEvidence({report,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now});
test("publication remains closed when independent flag is disabled",()=>assert.deepEqual(evaluateMarketPublicationGate({internalCalibrationEvidence:evidence(),expectedMarket,now}),{allowed:false,reason:"MARKET_PUBLICATION_FLAG_DISABLED"}));
test("internal calibration opens only a matching market with adequate strict OOS evidence",()=>{const e=evidence();assert.ok(e);assert.deepEqual(evaluateMarketPublicationGate({publicationEnabled:true,internalCalibrationEvidence:e,expectedMarket,now}),{allowed:true,evidence:"GASTERUS_INTERNAL_CALIBRATION",sampleSize:240,brierSkillScore:0.04,logLossSkillScore:0.03,brierSkillLower:0.005,logLossSkillLower:0.004,confidenceLevel:0.95,bootstrapReplicates:2000,ece:0.045,independenceMethod:null});});
test("insufficient sample, negative skill, high ECE, HT and AH remain closed",()=>{const weak={...report,metrics:{strictOos:{...report.metrics.strictOos,fullTimeOneXTwo:{sample:199,brierSkillScore:0.1,logLossSkillScore:0.1}}}};assert.equal(buildInternalModelCalibrationEvidence({report:weak,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);const neg={...report,metrics:{strictOos:{...report.metrics.strictOos,fullTimeOneXTwo:{sample:240,brierSkillScore:-0.01,logLossSkillScore:0.03}}}};assert.equal(buildInternalModelCalibrationEvidence({report:neg,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);const high={...report,calibration:{strictOos:{...report.calibration.strictOos,fullTimeOneXTwo:{ece:0.081}}}};assert.equal(buildInternalModelCalibrationEvidence({report:high,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);assert.equal(buildInternalModelCalibrationEvidence({report,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,periodCode:"HT",now}),null);assert.equal(buildInternalModelCalibrationEvidence({report,providerEventId:expectedMarket.providerEventId,marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",now}),null);});
test("evidence cannot be replayed for another event or market and expires closed",()=>{const e=evidence();assert.equal(evaluateMarketPublicationGate({publicationEnabled:true,internalCalibrationEvidence:e,expectedMarket:{...expectedMarket,providerEventId:"sr:sport_event:99999"},now}).allowed,false);assert.equal(evaluateMarketPublicationGate({publicationEnabled:true,internalCalibrationEvidence:e,expectedMarket:{...expectedMarket,marketCode:"SOCCER_TOTALS_2WAY"},now}).allowed,false);assert.equal(evaluateMarketPublicationGate({publicationEnabled:true,internalCalibrationEvidence:e,expectedMarket,now:now+25*60*60*1000}).allowed,false);});
test("truthy non-boolean publication values cannot open publication",()=>assert.equal(evaluateMarketPublicationGate({publicationEnabled:"true",internalCalibrationEvidence:evidence(),expectedMarket,now}).allowed,false));
test("calibrated strict OOS metrics take precedence over raw metrics",()=>{
 const raw=report.metrics.strictOos.fullTimeOneXTwo;
 const calibrated={sample:240,brierSkillScore:-0.01,logLossSkillScore:0.03};
 const altered={...report,metrics:{...report.metrics,strictOosCalibrated:{...report.metrics.strictOosCalibrated,fullTimeOneXTwo:calibrated}}};
 assert.equal(buildInternalModelCalibrationEvidence({report:altered,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);
 assert.ok(raw.brierSkillScore>0);
});

test("positive point skill is rejected unless both 95% paired-bootstrap lower bounds exceed zero",()=>{
 const weakCi={...report,confidenceIntervals:{strictOosCalibrated:{...report.confidenceIntervals.strictOosCalibrated,fullTimeOneXTwo:{...report.confidenceIntervals.strictOosCalibrated.fullTimeOneXTwo,brierSkillScore:{lower:-0.01,upper:0.08}}}}};
 assert.equal(buildInternalModelCalibrationEvidence({report:weakCi,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);
 const missing={...report,confidenceIntervals:{strictOosCalibrated:{...report.confidenceIntervals.strictOosCalibrated,fullTimeOneXTwo:{...report.confidenceIntervals.strictOosCalibrated.fullTimeOneXTwo,replicates:1000}}}};
 assert.equal(buildInternalModelCalibrationEvidence({report:missing,providerEventId:expectedMarket.providerEventId,marketCode:expectedMarket.marketCode,now}),null);
});

test("Asian Handicap remains closed without independent line-specific price evidence",()=>{
 const ahReport=structuredClone(report);
 const metric={sample:240,brierSkillScore:0.025,logLossSkillScore:0.02};
 const calibration={ece:0.05};
 ahReport.metrics.strictOos.fullTimeAsianHandicapHomeMinus025=metric;
 ahReport.metrics.strictOosCalibrated.fullTimeAsianHandicapHomeMinus025=metric;
 ahReport.calibration.strictOos.fullTimeAsianHandicapHomeMinus025=calibration;
 ahReport.calibration.strictOosCalibrated.fullTimeAsianHandicapHomeMinus025=calibration;
 ahReport.confidenceIntervals.strictOosCalibrated.fullTimeAsianHandicapHomeMinus025={
  status:"computed",confidenceLevel:0.95,replicates:2000,
  brierSkillScore:{lower:0.004,upper:0.06},
  logLossSkillScore:{lower:0.003,upper:0.05}
 };
 assert.equal(buildInternalModelCalibrationEvidence({
  report:ahReport,providerEventId:"sr:sport_event:12345",
  marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.25,now
 }),null);
});

test("O/U publication evidence fails closed on non-positive skill and 95% intervals crossing zero",()=>{
 const market={providerEventId:"sr:sport_event:12345",marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.5};
 const negative=structuredClone(report);
 negative.metrics.strictOosCalibrated.fullTimeOverUnder25={sample:237,brierSkillScore:-0.01,logLossSkillScore:-0.02};
 negative.confidenceIntervals.strictOosCalibrated.fullTimeOverUnder25={
  status:"computed",confidenceLevel:0.95,replicates:2000,
  brierSkillScore:{lower:-0.04,upper:0.01},
  logLossSkillScore:{lower:-0.03,upper:0.01}
 };
 assert.equal(buildInternalModelCalibrationEvidence({
  report:negative,providerEventId:market.providerEventId,
  marketCode:market.marketCode,lineValue:2.5,now
 }),null);
 const positivePointOnly=structuredClone(report);
 positivePointOnly.metrics.strictOosCalibrated.fullTimeOverUnder25={
  sample:237,brierSkillScore:0.01,logLossSkillScore:0.02
 };
 positivePointOnly.confidenceIntervals.strictOosCalibrated.fullTimeOverUnder25={
  status:"computed",confidenceLevel:0.95,replicates:2000,
  brierSkillScore:{lower:-0.001,upper:0.04},
  logLossSkillScore:{lower:0.001,upper:0.05}
 };
 assert.equal(buildInternalModelCalibrationEvidence({
  report:positivePointOnly,providerEventId:market.providerEventId,
  marketCode:market.marketCode,lineValue:2.5,now
 }),null);
});
