import test from "node:test";
import assert from "node:assert/strict";
import { buildWalkForwardSoccerBacktest, buildCompetitionScopedWalkForwardSoccerBacktest } from "../src/sportsbook-next/internal-model-backtest.js";
import { isInternalMarketSettlementEnabled } from "../src/sportsbook-next/internal-soccer-model.js";

function row(index,homeScore,awayScore){
  return {
    provider_event_id:`sr:sport_event:${100000+index}`,
    scheduled_at:new Date(Date.UTC(2025,0,1,0,index)).toISOString(),
    received_at:new Date(Date.UTC(2025,0,1,0,index,30)).toISOString(),
    event_status:"closed",verified:true,home_score:homeScore,away_score:awayScore,
    provider_payload:{
      sport_event:{competitors:[
        {id:"sr:competitor:1",name:"Home FC",qualifier:"home"},
        {id:"sr:competitor:2",name:"Away FC",qualifier:"away"}
      ]},
      sport_event_status:{period_scores:[
        {type:"regular_period",number:1,home_score:Math.floor(homeScore/2),away_score:Math.floor(awayScore/2)},
        {type:"regular_period",number:2,home_score:homeScore-Math.floor(homeScore/2),away_score:awayScore-Math.floor(awayScore/2)}
      ]}
    }
  };
}

test("walk-forward backtest uses only prior team history and emits OOS metrics",()=>{
  const rows=Array.from({length:40},(_,i)=>row(i,i%3===0?2:1,i%3===1?2:0));
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  assert.equal(result.sample.validRows,40);
  assert.equal(result.sample.trainingRows,28);
  assert.equal(result.sample.oosRows,12);
  assert.ok(result.sample.strictOos.ftPredictions>0);
  assert.ok(result.sample.walkForward.ftPredictions>result.sample.strictOos.ftPredictions);
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeOneXTwo.brier));
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeOneXTwo.logLoss));
  const counts={HOME:1,DRAW:1,AWAY:1};
  const outcome=item=>item.home_score>item.away_score?"HOME":item.home_score<item.away_score?"AWAY":"DRAW";
  for(const item of rows.slice(0,28))counts[outcome(item)]++;
  let rollingBaselineBrier=0,rollingBaselineLogLoss=0;
  for(const item of rows.slice(28)){
    const total=counts.HOME+counts.DRAW+counts.AWAY;
    const probabilities=Object.fromEntries(Object.entries(counts).map(([key,value])=>[key,value/total]));
    const actual=outcome(item);
    rollingBaselineBrier+=Object.entries(probabilities).reduce((sum,[key,p])=>sum+(p-(key===actual?1:0))**2,0);
    rollingBaselineLogLoss-=Math.log(probabilities[actual]);
    counts[actual]++;
  }
  assert.equal(result.metrics.strictOos.fullTimeOneXTwo.baselineBrier,
    Number((rollingBaselineBrier/12).toFixed(6)));
  assert.equal(result.metrics.strictOos.fullTimeOneXTwo.baselineLogLoss,
    Number((rollingBaselineLogLoss/12).toFixed(6)));
  assert.equal(result.metrics.strictOosCalibrated.fullTimeOneXTwo.baselineBrier,
    Number((rollingBaselineBrier/12).toFixed(6)));
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeOverUnder25.brier));
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeOverUnder25.logLoss));
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeAsianHandicapHomeMinus075.brier));
  assert.ok(Number.isFinite(result.metrics.strictOos.fullTimeAsianHandicapHomeMinus075.logLoss));
  assert.equal(result.asianHandicapByLine.lines.length,33);
  for(const line of result.asianHandicapByLine.lines){
    const item=result.asianHandicapByLine.byLine[Number(line).toFixed(2)];
    assert.ok(item);
    assert.equal(item.independenceMethod,"CHRONOLOGICAL_EMPIRICAL_GOAL_MARGIN_DISTRIBUTION_V1");
    assert.ok(Number.isSafeInteger(item.sample));
    assert.ok(item.metrics.brierSkillScore===null||Number.isFinite(item.metrics.brierSkillScore));
    assert.ok(item.metrics.logLossSkillScore===null||Number.isFinite(item.metrics.logLossSkillScore));
  }
  assert.equal(result.ahPredictionProvenance.status,"VERIFIED");
  assert.equal(result.ahPredictionProvenance.strictOutOfSample,true);
  assert.equal(result.ahPredictionProvenance.verificationMethod,"RESULT_RECEIPT_TIME_WALK_FORWARD_V1");
  assert.ok(Number.isFinite(result.metrics.strictOos.halfTimeCurrent45Percent.brier));
  assert.ok(Number.isFinite(result.metrics.strictOos.halfTimeIndependent.logLoss));
  assert.ok(Number.isFinite(result.metrics.walkForward.fullTimeOneXTwo.brier));
  assert.ok(Number.isFinite(result.calibration.strictOos.fullTimeOneXTwo.ece));
  assert.ok(Number.isFinite(result.calibration.strictOos.fullTimeAsianHandicapHomeMinus075.ece));
  assert.ok(Number.isFinite(result.metrics.strictOosCalibrated.fullTimeOneXTwo.brier));
  assert.equal(result.metrics.strictOosCalibrated.fullTimeOneXTwo.sample,result.metrics.strictOos.fullTimeOneXTwo.sample);
  assert.equal(result.modelParameters.oosCalibration.fitScope,"training-only-walk-forward");
  assert.ok(result.modelParameters.oosCalibration.fullTimeOneXTwo.trainingSample>0);
  assert.ok(result.modelParameters.oosCalibration.fullTimeOverUnder25.trainingSample>0);
  assert.ok(Number.isFinite(result.calibration.walkForward.halfTimeIndependent.ece));
  assert.equal(result.sample.halfTimeScoreRows,40);
  assert.ok(result.sample.strictOos.halfTimeIndependentPredictions>0);
});

test("AH provenance fails closed when any historical result lacks receipt time",()=>{
  const rows=Array.from({length:40},(_,i)=>row(i,i%3===0?2:1,i%3===1?2:0));
  delete rows[5].received_at;
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  assert.equal(result.ahPredictionProvenance.status,"UNVERIFIED_RESULT_AVAILABILITY");
  assert.equal(result.ahPredictionProvenance.strictOutOfSample,false);
  assert.equal(result.asianHandicapByLine.byLine["-0.75"].sample,0);
});

test("walk-forward backtest sorts by scheduled time then event id",()=>{
  const rows=[row(3,1,0),row(1,0,0),row(2,2,1),row(4,1,1),row(5,2,0),row(6,0,1),row(7,1,0),row(8,0,0),row(9,2,2),row(10,1,0)];
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.5});
  assert.equal(result.oosWindow.start,rows.slice().sort((a,b)=>Date.parse(a.scheduled_at)-Date.parse(b.scheduled_at))[5].scheduled_at);
});

test("walk-forward backtest rejects invalid competitor identities without throwing",()=>{
  const rows=[row(1,1,0),{...row(2,0,0),provider_payload:{sport_event:{competitors:[]}}},row(3,2,1),row(4,1,0),row(5,0,0),row(6,2,0),row(7,1,1),row(8,0,1),row(9,2,2),row(10,1,0)];
  const result=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.5});
  assert.equal(result.sample.invalidRows,1);
});


test("internal market publication uses GASTERUS settlement catalog, not optional Regular v1 mappings", () => {
  const enabled = new Set(["SOCCER_1X2_3WAY", "SOCCER_TOTALS_2WAY", "SOCCER_ASIAN_HANDICAP_2WAY"]);
  assert.equal(isInternalMarketSettlementEnabled("SOCCER_1X2_3WAY", enabled), true);
  assert.equal(isInternalMarketSettlementEnabled("SOCCER_TOTALS_2WAY", enabled), true);
  assert.equal(isInternalMarketSettlementEnabled("SOCCER_ASIAN_HANDICAP_2WAY", enabled), true);
  assert.equal(isInternalMarketSettlementEnabled("SOCCER_1X2_3WAY", new Set()), false);
  assert.equal(isInternalMarketSettlementEnabled("UNSUPPORTED_MARKET", enabled), false);
  assert.equal(isInternalMarketSettlementEnabled("SOCCER_1X2_3WAY", null), false);
});

 
test("multi-competition walk-forward reports isolate every competition",()=>{
  const first=Array.from({length:40},(_,i)=>({...row(i+1,i%3===0?2:1,i%3===1?2:0),competition_id:"sr:competition:17"}));
  const second=Array.from({length:40},(_,i)=>({...row(i+101,i%2===0?0:3,i%2===0?2:0),competition_id:"sr:competition:18"}));
  const combined=buildCompetitionScopedWalkForwardSoccerBacktest([...first,...second],{trainFraction:0.7});
  assert.equal(combined.sample.sourceRows,80);
  assert.equal(combined.sample.competitionCount,2);
  assert.equal(combined.modelParameters.crossCompetitionPooling,false);
  const a=combined.byCompetition.find(item=>item.competitionId==="sr:competition:17");
  const b=combined.byCompetition.find(item=>item.competitionId==="sr:competition:18");
  assert.ok(a&&b);
  assert.equal(Object.keys(a.marketReadiness.fullTimeAsianHandicapByLine).length,33);
  assert.equal(a.ahPredictionProvenance.status,"VERIFIED");
  assert.deepEqual(a.metrics,buildWalkForwardSoccerBacktest(first,{trainFraction:0.7}).metrics);
  assert.deepEqual(b.metrics,buildWalkForwardSoccerBacktest(second,{trainFraction:0.7}).metrics);
  assert.equal(a.bootstrapFt1x2.status,"insufficient_sample");
  assert.equal(a.bootstrapOu25.status,"insufficient_sample");
  assert.equal(a.bootstrapAhHomeMinus075.status,"insufficient_sample");
});

test("FT 1X2 parameter search is nested inside the outer training window",()=>{
  const rows=Array.from({length:300},(_,i)=>row(i+1000,i%4===0?3:i%3===0?2:1,i%5===0?2:i%2));
  const report=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  assert.equal(report.sample.trainingRows,210);
  assert.equal(report.modelParameters.hyperparameterTuning.fitScope,"outer-training-only-inner-chronological-validation");
  assert.equal(report.modelParameters.hyperparameterTuning.selectionMarket,"FT_1X2");
  assert.equal(report.modelParameters.hyperparameterTuning.candidatesEvaluated,27);
  assert.ok(report.modelParameters.hyperparameterTuning.innerValidationSample>0);
  assert.ok([1.35,1.45,1.55].includes(report.modelParameters.homeGoalBaseline));
  assert.ok([1.05,1.15,1.25].includes(report.modelParameters.awayGoalBaseline));
  assert.ok([16,24,32].includes(report.modelParameters.kFactor));
  assert.ok([50,65,80].includes(report.modelParameters.homeAdvantage));
});

test("O/U rolling-baseline blend is selected only from inner chronological validation",()=>{
  const rows=Array.from({length:320},(_,i)=>row(i+3000,i%4===0?3:i%3===0?2:1,i%5===0?2:i%2));
  const report=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  const blend=report.modelParameters.oosCalibration.overUnderRollingBlend;
  assert.equal(blend.fitScope,"inner-chronological-validation-only");
  assert.equal(blend.candidatesEvaluated,4);
  assert.ok([0.25,0.5,0.75,1].includes(blend.modelWeight));
  assert.ok(blend.validationSample>0);
  assert.equal(report.metrics.strictOosCalibrated.fullTimeOverUnder25.sample,
    report.metrics.strictOos.fullTimeOverUnder25.sample);
  const inner=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7,tune:false});
  assert.equal(inner.confidenceIntervals.status,"skipped_inner_validation");
  const intervals=report.confidenceIntervals.strictOosCalibrated;
  assert.equal(intervals.fullTimeOneXTwo.method,"paired-circular-moving-block-bootstrap");
  assert.equal(intervals.fullTimeOneXTwo.status,"computed");
  assert.equal(intervals.fullTimeOneXTwo.replicates,2000);
  assert.ok(intervals.fullTimeOneXTwo.blockLength>=2);
  assert.ok(Number.isFinite(intervals.fullTimeOneXTwo.brierSkillScore.lower));
  assert.ok(intervals.fullTimeOneXTwo.brierSkillScore.lower<=intervals.fullTimeOneXTwo.brierSkillScore.upper);
  assert.equal(intervals.fullTimeOverUnder25.status,"computed");
  const ahInterval=report.confidenceIntervals.strictOosCalibrated.fullTimeAsianHandicapHomeMinus075;
  assert.equal(ahInterval.status,"computed");
  assert.equal(ahInterval.replicates,2000);
  assert.ok(Number.isFinite(ahInterval.brierSkillScore.lower));
  assert.ok(Number.isFinite(ahInterval.logLossSkillScore.lower));
  assert.equal(report.metrics.strictOosCalibrated.fullTimeAsianHandicapHomeMinus075.sample,
    report.sample.strictOos.asianHandicapHomeMinus075Predictions);
  assert.ok(Number.isFinite(intervals.fullTimeOverUnder25.logLossSkillScore.lower));
  const repeated=buildWalkForwardSoccerBacktest(rows,{trainFraction:0.7});
  assert.deepEqual(repeated.confidenceIntervals.strictOosCalibrated,intervals);
  assert.equal(intervals.fullTimeOverUnder25.dependenceAssumption,
    "local serial dependence is approximated by resampling contiguous circular blocks");
});


test("strict OOS skill confidence intervals are reported per competition",()=>{
  const first=Array.from({length:320},(_,i)=>({...row(i+5000,i%4===0?3:i%3===0?2:1,i%5===0?2:i%2),competition_id:"sr:competition:17"}));
  const report=buildWalkForwardSoccerBacktest(first,{trainFraction:0.7});
  const intervals=report.confidenceIntervals.strictOosCalibrated;
  assert.equal(report.confidenceIntervals.method,"paired-circular-moving-block-bootstrap");
  for(const market of [intervals.fullTimeOneXTwo,intervals.fullTimeOverUnder25]){
    assert.equal(market.status,"computed");
    assert.equal(market.replicates,2000);
    assert.equal(market.confidenceLevel,0.95);
    assert.ok(market.blockLength>=2);
    for(const metric of [market.brierSkillScore,market.logLossSkillScore]){
      assert.ok(Number.isFinite(metric.lower));
      assert.ok(Number.isFinite(metric.upper));
      assert.ok(metric.lower<=metric.upper);
    }
  }
  const scoped=buildCompetitionScopedWalkForwardSoccerBacktest(first,{trainFraction:0.7});
  assert.deepEqual(scoped.byCompetition[0].confidenceIntervals,report.confidenceIntervals);
});
