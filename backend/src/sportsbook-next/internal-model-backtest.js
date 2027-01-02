import {
  buildPoissonScoreMatrix,
  calculateAsianSettlementProbabilities,
  calculateSoccerFairMarkets,
  updateEloRatings
} from "./internal-soccer-model.js";
import { parseInternalModelTeamPair } from "./internal-model-replay.js";
import { buildChronologicalAhValidation, __asianHandicapValidator } from "./asian-handicap-validator.js";
import { INTERNAL_CALIBRATION_MODEL_VERSION } from "./market-publication-gate.js";
import { createHash } from "node:crypto";

const DEFAULT_TRAIN_FRACTION=0.7;
const clampProbability=value=>Math.min(1-1e-12,Math.max(1e-12,value));
const actualResult=(home,away)=>home>away?"HOME":home<away?"AWAY":"DRAW";
const AH_KEYS=["FULL_WIN","HALF_WIN","FULL_LOSS"];
const actualAsianHandicapHomeMinus075=(home,away)=>home-away>=2?"FULL_WIN":home-away===1?"HALF_WIN":"FULL_LOSS";
const toIso=value=>value?new Date(value).toISOString():null;

function parseFirstHalfScore(row){
  let payload=row?.provider_payload;
  if(typeof payload==="string"){try{payload=JSON.parse(payload);}catch{return null;}}
  const periods=payload?.sport_event_status?.period_scores;
  if(!Array.isArray(periods))return null;
  const first=periods.filter(period=>Number(period?.number)===1&&String(period?.type||"").toLowerCase()==="regular_period");
  if(first.length!==1)return null;
  const home=Number(first[0].home_score),away=Number(first[0].away_score);
  if(!Number.isSafeInteger(home)||home<0||!Number.isSafeInteger(away)||away<0)return null;
  return {home,away};
}

function metricRows(predictions,keys,fallbackBaseline){
  if(!predictions.length)return {sample:0,brier:null,logLoss:null,baselineBrier:null,baselineLogLoss:null,brierSkillScore:null,logLossSkillScore:null};
  let brier=0,logLoss=0,baselineBrier=0,baselineLogLoss=0;
  for(const row of predictions){
    const actualIndex=keys.indexOf(row.actual);
    const probabilities=keys.map(key=>row.probabilities[key]);
    const baselineSource=row.baselineProbabilities||fallbackBaseline;
    const baseline=keys.map(key=>baselineSource[key]);
    brier+=probabilities.reduce((sum,p,index)=>sum+(p-(index===actualIndex?1:0))**2,0);
    logLoss-=Math.log(clampProbability(probabilities[actualIndex]));
    baselineBrier+=baseline.reduce((sum,p,index)=>sum+(p-(index===actualIndex?1:0))**2,0);
    baselineLogLoss-=Math.log(clampProbability(baseline[actualIndex]));
  }
  brier/=predictions.length;logLoss/=predictions.length;
  baselineBrier/=predictions.length;baselineLogLoss/=predictions.length;
  return {
    sample:predictions.length,
    brier:Number(brier.toFixed(6)),
    logLoss:Number(logLoss.toFixed(6)),
    baselineBrier:Number(baselineBrier.toFixed(6)),
    baselineLogLoss:Number(baselineLogLoss.toFixed(6)),
    brierSkillScore:Number((1-brier/baselineBrier).toFixed(6)),
    logLossSkillScore:Number((1-logLoss/baselineLogLoss).toFixed(6))
  };
}

function pairedBlockBootstrapSkillInterval(predictions,keys,fallbackBaseline,{replicates=2000,seed=0x47535452}={}){
  const sample=predictions.length;
  if(sample<30)return {
    method:"paired-circular-moving-block-bootstrap",status:"insufficient_sample",
    sample,replicates:0,requestedReplicates:replicates,blockLength:null,
    confidenceLevel:0.95,brierSkillScore:{lower:null,upper:null},
    logLossSkillScore:{lower:null,upper:null},
    dependenceAssumption:"local serial dependence is approximated by resampling contiguous circular blocks"
  };
  const rows=predictions.map(row=>{
    const actualIndex=keys.indexOf(row.actual);
    const baselineSource=row.baselineProbabilities||fallbackBaseline;
    if(actualIndex<0||!baselineSource||keys.some(key=>
      !Number.isFinite(Number(row.probabilities?.[key]))||
      !Number.isFinite(Number(baselineSource[key]))))
      throw new TypeError("INTERNAL_MODEL_BOOTSTRAP_INPUT_INVALID");
    return {
      actualIndex,
      probabilities:keys.map(key=>Number(row.probabilities[key])),
      baseline:keys.map(key=>Number(baselineSource[key]))
    };
  });
  const blockLength=Math.max(2,Math.ceil(Math.cbrt(sample)));
  let state=seed>>>0;
  const random=()=>{
    state^=state<<13;state^=state>>>17;state^=state<<5;
    return (state>>>0)/0x100000000;
  };
  const scores={brier:[],logLoss:[]};
  for(let iteration=0;iteration<replicates;iteration++){
    let brier=0,baselineBrier=0,logLoss=0,baselineLogLoss=0,count=0;
    while(count<sample){
      const start=Math.floor(random()*sample);
      for(let offset=0;offset<blockLength&&count<sample;offset++){
        const row=rows[(start+offset)%sample],actual=row.actualIndex;
        brier+=row.probabilities.reduce((sum,p,index)=>sum+(p-(index===actual?1:0))**2,0);
        baselineBrier+=row.baseline.reduce((sum,p,index)=>sum+(p-(index===actual?1:0))**2,0);
        logLoss-=Math.log(clampProbability(row.probabilities[actual]));
        baselineLogLoss-=Math.log(clampProbability(row.baseline[actual]));
        count++;
      }
    }
    scores.brier.push(1-(brier/baselineBrier));
    scores.logLoss.push(1-(logLoss/baselineLogLoss));
  }
  const interval=values=>{
    values.sort((a,b)=>a-b);
    return {
      lower:Number(values[Math.floor((replicates-1)*0.025)].toFixed(6)),
      upper:Number(values[Math.ceil((replicates-1)*0.975)].toFixed(6))
    };
  };
  return {
    method:"paired-circular-moving-block-bootstrap",status:"computed",
    sample,replicates,blockLength,confidenceLevel:0.95,
    seed:seed>>>0,
    brierSkillScore:interval(scores.brier),
    logLossSkillScore:interval(scores.logLoss),
    dependenceAssumption:"local serial dependence is approximated by resampling contiguous circular blocks"
  };
}

function calibrationSummary(rows,bins=10){
  if(!rows.length)return {ece:null,bins:[]};
  const buckets=Array.from({length:bins},()=>({count:0,predicted:0,observed:0}));
  for(const row of rows){
    const index=Math.min(bins-1,Math.floor(clampProbability(row.probability)*bins));
    const bucket=buckets[index];bucket.count++;bucket.predicted+=row.probability;bucket.observed+=row.observed;
  }
  let ece=0;
  const output=buckets.map((bucket,index)=>{
    if(!bucket.count)return {bin:index,count:0,meanPredicted:null,observedRate:null};
    const meanPredicted=bucket.predicted/bucket.count,observedRate=bucket.observed/bucket.count;
    ece+=bucket.count/rows.length*Math.abs(meanPredicted-observedRate);
    return {bin:index,count:bucket.count,meanPredicted:Number(meanPredicted.toFixed(4)),observedRate:Number(observedRate.toFixed(4))};
  });
  return {ece:Number(ece.toFixed(6)),bins:output};
}

function smoothedOutcomeBaseline(rows,scoreOf){
  const counts={HOME:1,DRAW:1,AWAY:1};
  let count=0;
  for(const row of rows){
    const score=scoreOf(row);if(!score)continue;
    counts[actualResult(score.home,score.away)]++;count++;
  }
  const total=Object.values(counts).reduce((sum,value)=>sum+value,0);
  return {probabilities:Object.fromEntries(Object.entries(counts).map(([key,value])=>[key,value/total])),count};
}

function smoothedOverUnderBaseline(rows,scoreOf){
  let over=1,under=1,count=0;
  for(const row of rows){
    const score=scoreOf(row);if(!score)continue;
    if(score.home+score.away>2.5)over++;else under++;
    count++;
  }
  return {probabilities:{OVER:over/(over+under),UNDER:under/(over+under)},count};
}
function smoothedAsianHandicapBaseline(rows){
  const counts={FULL_WIN:1,HALF_WIN:1,FULL_LOSS:1};
  for(const row of rows)counts[actualAsianHandicapHomeMinus075(row._home,row._away)]++;
  const total=Object.values(counts).reduce((sum,value)=>sum+value,0);
  return {probabilities:Object.fromEntries(Object.entries(counts).map(([key,value])=>[key,value/total]))};
}

function rollingOutcomeProbabilities(counts){
  const total=Object.values(counts).reduce((sum,value)=>sum+value,0);
  return Object.fromEntries(Object.entries(counts).map(([key,value])=>[key,value/total]));
}

function stateFor(map,team){
  return map.get(team.id)||{eloRating:1500,matchesPlayed:0,goalsFor:0,goalsAgainst:0};
}
function calibrationRows(predictions,keys=["HOME","DRAW","AWAY"]){
  return predictions.flatMap(row=>keys.map(key=>({probability:row.probabilities[key],observed:row.actual===key?1:0})));
}
function calibrationRowsOverUnder(predictions){
  return predictions.map(row=>({probability:row.probabilities.OVER,observed:row.actual==="OVER"?1:0}));
}

const clampValue=(value,min,max)=>Math.min(max,Math.max(min,value));
function sigmoid(value){return 1/(1+Math.exp(-clampValue(value,-30,30)));}
function logit(value){const p=clampProbability(Number(value));return Math.log(p/(1-p));}
function applyTemperature(probabilities,keys,temperature){
  const logits=keys.map(key=>Math.log(clampProbability(Number(probabilities[key])))/temperature);
  const maximum=Math.max(...logits),weights=logits.map(value=>Math.exp(value-maximum));
  const total=weights.reduce((sum,value)=>sum+value,0);
  return Object.fromEntries(keys.map((key,index)=>[key,weights[index]/total]));
}
function fitMulticlassTemperature(predictions,keys){
  if(predictions.length<30)return {temperature:1,trainingSample:predictions.length,fit:"identity_insufficient_training"};
  let best={temperature:1,loss:Number.POSITIVE_INFINITY};
  for(let step=50;step<=300;step++){
    const temperature=step/100;
    let loss=0;
    for(const row of predictions){
      const probabilities=applyTemperature(row.probabilities,keys,temperature);
      loss-=Math.log(clampProbability(probabilities[row.actual]));
    }
    loss/=predictions.length;
    if(loss<best.loss)best={temperature,loss};
  }
  return {temperature:best.temperature,trainingSample:predictions.length,trainingLogLoss:Number(best.loss.toFixed(6)),fit:"training_only_temperature"};
}
function fitBinaryPlatt(predictions){
  if(predictions.length<30)return {intercept:0,slope:1,trainingSample:predictions.length,fit:"identity_insufficient_training"};
  const rows=predictions.map(row=>({
    x:logit(row.probabilities.OVER),
    y:row.actual==="OVER"?1:0
  }));
  let intercept=0,slope=1;
  const interceptPenalty=0.01,slopePenalty=1;
  for(let iteration=0;iteration<100;iteration++){
    let g0=interceptPenalty*intercept,g1=slopePenalty*(slope-1);
    let h00=interceptPenalty,h01=0,h11=slopePenalty;
    for(const row of rows){
      const probability=sigmoid(intercept+slope*row.x);
      const weight=probability*(1-probability);
      const error=probability-row.y;
      g0+=error;g1+=error*row.x;
      h00+=weight;h01+=weight*row.x;h11+=weight*row.x*row.x;
    }
    const determinant=h00*h11-h01*h01;
    if(!(determinant>1e-12))break;
    const deltaIntercept=(g0*h11-g1*h01)/determinant;
    const deltaSlope=(g1*h00-g0*h01)/determinant;
    intercept=clampValue(intercept-deltaIntercept,-2,2);
    slope=clampValue(slope-deltaSlope,0.25,4);
    if(Math.abs(deltaIntercept)+Math.abs(deltaSlope)<1e-8)break;
  }
  let loss=0;
  for(const row of rows){
    const p=clampProbability(sigmoid(intercept+slope*row.x));
    loss-=row.y?Math.log(p):Math.log(1-p);
  }
  return {intercept:Number(intercept.toFixed(6)),slope:Number(slope.toFixed(6)),
    trainingSample:predictions.length,trainingLogLoss:Number((loss/predictions.length).toFixed(6)),
    fit:"training_only_regularized_platt"};
}
function selectOverUnderRollingBlend(calibrated,rollingBaseline){
  const candidates=[0.25,0.5,0.75,1];
  let best=null;
  for(const modelWeight of candidates){
    const blended=calibrated.map((row,index)=>{
      const baseline=rollingBaseline[index]?.baselineProbabilities;
      if(!baseline)throw new TypeError("INTERNAL_MODEL_OU_ROLLING_BASELINE_MISSING");
      const over=clampProbability(modelWeight*row.probabilities.OVER+(1-modelWeight)*baseline.OVER);
      return {...row,probabilities:{OVER:over,UNDER:1-over},baselineProbabilities:baseline};
    });
    const metrics=metricRows(blended,["OVER","UNDER"],{OVER:0.5,UNDER:0.5});
    const ece=calibrationSummary(calibrationRowsOverUnder(blended)).ece??1;
    const score=Math.min(metrics.brierSkillScore,metrics.logLossSkillScore)-Math.max(0,ece-0.08);
    if(Number.isFinite(score)&&(!best||score>best.score))
      best={modelWeight,score,metrics,ece};
  }
  return {
    fitScope:"inner-chronological-validation-only",
    candidatesEvaluated:candidates.length,
    modelWeight:best?.modelWeight??1,
    validationSample:best?.metrics.sample??0,
    brierSkillScore:best?.metrics.brierSkillScore??null,
    logLossSkillScore:best?.metrics.logLossSkillScore??null,
    ece:best?.ece??null,
    selectedScore:Number.isFinite(best?.score)?Number(best.score.toFixed(6)):null
  };
}
function calibratePredictions(predictions,keys,parameters){
  return predictions.map(row=>{
    const probabilities=keys.length===3
      ?applyTemperature(row.probabilities,keys,parameters.temperature)
      :(()=>{
        const over=sigmoid(parameters.intercept+parameters.slope*logit(row.probabilities.OVER));
        return {OVER:over,UNDER:1-over};
      })();
    return {...row,probabilities};
  });
}

export function buildWalkForwardSoccerBacktest(rows,{trainFraction=DEFAULT_TRAIN_FRACTION,modelParameters={},tune=true}={}){
  if(!Array.isArray(rows)||!Number.isFinite(trainFraction)||trainFraction<0.5||trainFraction>=0.9)
    throw new TypeError("INTERNAL_MODEL_BACKTEST_INPUT_INVALID");
  const ordered=[...rows].sort((a,b)=>{
    const delta=Date.parse(a?.scheduled_at)-Date.parse(b?.scheduled_at);
    return Number.isFinite(delta)&&delta!==0?delta:String(a?.provider_event_id||"").localeCompare(String(b?.provider_event_id||""));
  });
  const valid=[],invalid=[],seen=new Set();
  for(const row of ordered){
    const pair=parseInternalModelTeamPair(row),id=String(row?.provider_event_id||"");
    const home=Number(row?.home_score),away=Number(row?.away_score);
    if(!id||seen.has(id)||!Number.isFinite(Date.parse(row?.scheduled_at))||
       !Number.isSafeInteger(home)||home<0||!Number.isSafeInteger(away)||away<0||!pair){
      invalid.push(id||"unknown");continue;
    }
    seen.add(id);
    valid.push({...row,_home:home,_away:away,_pair:pair,_halfTime:parseFirstHalfScore(row)});
  }
  const splitIndex=Math.floor(valid.length*trainFraction);
  const training=valid.slice(0,splitIndex),oos=valid.slice(splitIndex);
  const defaultModelParameters={homeAdvantage:65,kFactor:24,homeGoalBaseline:1.45,awayGoalBaseline:1.15,leagueGoalsPerTeam:1.30,priorMatches:10};
  let activeModelParameters={...defaultModelParameters,...modelParameters};
  let hyperparameterTuning={fitScope:"not_run",candidatesEvaluated:0,selectedParameters:activeModelParameters};
  if(tune&&training.length>=200){
    const candidates=[];
    const baselinePairs=[
      {homeGoalBaseline:1.35,awayGoalBaseline:1.25},
      {homeGoalBaseline:1.45,awayGoalBaseline:1.15},
      {homeGoalBaseline:1.55,awayGoalBaseline:1.05}
    ];
    for(const baseline of baselinePairs){
      for(const kFactor of [16,24,32]){
        for(const homeAdvantage of [50,65,80]){
          candidates.push({...defaultModelParameters,...baseline,kFactor,homeAdvantage});
        }
      }
    }
    let best=null;
    for(const candidate of candidates){
      const inner=buildWalkForwardSoccerBacktest(training,{
        trainFraction:0.75,modelParameters:candidate,tune:false
      });
      const metric=inner.metrics.strictOosCalibrated?.fullTimeOneXTwo||
        inner.metrics.strictOos.fullTimeOneXTwo;
      const ece=inner.calibration.strictOosCalibrated?.fullTimeOneXTwo?.ece??
        inner.calibration.strictOos.fullTimeOneXTwo?.ece??1;
      const score=Math.min(Number(metric.brierSkillScore),Number(metric.logLossSkillScore))-
        Math.max(0,Number(ece)-0.08);
      if(Number.isFinite(score)&&(!best||score>best.score)){
        best={score,candidate,innerSample:metric.sample,brierSkillScore:metric.brierSkillScore,
          logLossSkillScore:metric.logLossSkillScore,ece,
          overUnderRollingBlend:inner.modelParameters.oosCalibration.overUnderRollingBlend};
      }
    }
    if(best)activeModelParameters={...best.candidate};
    hyperparameterTuning={
      fitScope:"outer-training-only-inner-chronological-validation",
      selectionMarket:"FT_1X2",
      candidatesEvaluated:candidates.length,
      innerValidationSample:best?.innerSample??0,
      selectedInnerBrierSkillScore:best?.brierSkillScore??null,
      selectedInnerLogLossSkillScore:best?.logLossSkillScore??null,
      selectedInnerEce:best?.ece??null,
      selectedInnerScore:Number.isFinite(best?.score)?Number(best.score.toFixed(6)):null,
      bothInnerSkillsPositive:Boolean(best&&best.brierSkillScore>0&&best.logLossSkillScore>0),
      selectedOverUnderRollingBlend:best?.overUnderRollingBlend??null,
      selectedParameters:activeModelParameters
    };
  }
  const baseline1x2=smoothedOutcomeBaseline(training,row=>({home:row._home,away:row._away}));
  const baselineOu=smoothedOverUnderBaseline(training,row=>({home:row._home,away:row._away}));
  const baselineAh=smoothedAsianHandicapBaseline(training);
  const baselineHt=smoothedOutcomeBaseline(training,row=>row._halfTime);
  const trainingHt=training.filter(row=>row._halfTime);
  const htHomeGoalBaseline=trainingHt.length?trainingHt.reduce((sum,row)=>sum+row._halfTime.home,0)/trainingHt.length:null;
  const htAwayGoalBaseline=trainingHt.length?trainingHt.reduce((sum,row)=>sum+row._halfTime.away,0)/trainingHt.length:null;
  const htLeagueGoalsPerTeam=trainingHt.length?(htHomeGoalBaseline+htAwayGoalBaseline)/2:null;
  const ftTeams=new Map(),htTeams=new Map();
  const strict={ft:[],ou:[],ouRolling:[],ah:[],ht45:[],htIndependent:[]};
  const strictAhPredictionsByLine=[];
  let latestResultReceivedAt=0,resultAvailabilityComplete=true;
  const walk={ft:[],ou:[],ah:[],ht45:[],htIndependent:[]};
  const rollingFt={HOME:1,DRAW:1,AWAY:1},rollingHt={HOME:1,DRAW:1,AWAY:1};
  const rollingAh={FULL_WIN:1,HALF_WIN:1,FULL_LOSS:1};
  let rollingOver=1,rollingUnder=1;
  let coldStartExcludedFt=0,coldStartExcludedHt45=0,coldStartExcludedHtIndependent=0;
  for(let index=0;index<valid.length;index++){
    const row=valid[index],pair=row._pair,actualFt=actualResult(row._home,row._away);
    const home=stateFor(ftTeams,pair.home),away=stateFor(ftTeams,pair.away);
    const htHome=stateFor(htTeams,pair.home),htAway=stateFor(htTeams,pair.away);
    const rollingFtBaseline=rollingOutcomeProbabilities(rollingFt);
    const rollingHtBaseline=rollingOutcomeProbabilities(rollingHt);
    const rollingOuBaseline={OVER:rollingOver/(rollingOver+rollingUnder),UNDER:rollingUnder/(rollingOver+rollingUnder)};
    let fullModel=null;
    if(home.matchesPlayed>=3&&away.matchesPlayed>=3){
      fullModel=calculateSoccerFairMarkets({
        homeRating:home.eloRating,awayRating:away.eloRating,
        homeMatches:home.matchesPlayed,awayMatches:away.matchesPlayed,
        homeGoalsFor:home.goalsFor,homeGoalsAgainst:home.goalsAgainst,
        awayGoalsFor:away.goalsFor,awayGoalsAgainst:away.goalsAgainst,
        homeAdvantage:activeModelParameters.homeAdvantage,
        homeGoalBaseline:activeModelParameters.homeGoalBaseline,
        awayGoalBaseline:activeModelParameters.awayGoalBaseline,
        leagueGoalsPerTeam:activeModelParameters.leagueGoalsPerTeam,
        priorMatches:activeModelParameters.priorMatches
      });
      const oneX2=fullModel.markets.find(m=>m.periodCode==="FT"&&m.marketCode==="SOCCER_1X2_3WAY");
      const probabilities=Object.fromEntries(oneX2.selections.map(s=>[s.selectionCode,Number(s.fairProbability)]));
      const prediction={eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),actual:actualFt,probabilities};
      walk.ft.push({...prediction,baselineProbabilities:rollingFtBaseline});
      const matrix=buildPoissonScoreMatrix(fullModel.expectedHomeGoals,fullModel.expectedAwayGoals);
      const totals=calculateAsianSettlementProbabilities(matrix,{marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.5});
      const overProbability=Number(totals.first.fairProbability);
      const ouPrediction={eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),actual:row._home+row._away>2.5?"OVER":"UNDER",probabilities:{OVER:overProbability,UNDER:1-overProbability}};
      walk.ou.push({...ouPrediction,baselineProbabilities:rollingOuBaseline});
      if(index>=splitIndex&&resultAvailabilityComplete&&latestResultReceivedAt>0&&
         latestResultReceivedAt<Date.parse(row.scheduled_at)){
        const probabilitiesByLine={};
        for(const lineValue of __asianHandicapValidator.SUPPORTED_LINES){
          const result=calculateAsianSettlementProbabilities(matrix,{
            marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue
          }).first;
          probabilitiesByLine[__asianHandicapValidator.lineKey(lineValue)]={
            FULL_WIN:Number(result.FULL_WIN),HALF_WIN:Number(result.HALF_WIN),
            PUSH:Number(result.PUSH),HALF_LOSS:Number(result.HALF_LOSS),
            FULL_LOSS:Number(result.FULL_LOSS)
          };
        }
        const priorRow=valid[index-1];
        strictAhPredictionsByLine.push({
          eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),
          predictionGeneratedAt:new Date(Date.parse(row.scheduled_at)-1).toISOString(),
          trainingDataThrough:new Date(latestResultReceivedAt).toISOString(),
          modelVersion:INTERNAL_CALIBRATION_MODEL_VERSION,probabilitiesByLine
        });
      }
      const ah=calculateAsianSettlementProbabilities(matrix,{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.75});
      const ahProbabilities=Object.fromEntries(AH_KEYS.map(key=>[key,Number(ah.first[key])]));
      const ahPrediction={eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),
        actual:actualAsianHandicapHomeMinus075(row._home,row._away),probabilities:ahProbabilities};
      const rollingAhBaseline=rollingOutcomeProbabilities(rollingAh);
      walk.ah.push({...ahPrediction,baselineProbabilities:rollingAhBaseline});
      if(index>=splitIndex){strict.ft.push({...prediction,baselineProbabilities:rollingFtBaseline});strict.ou.push(ouPrediction);strict.ouRolling.push({...ouPrediction,baselineProbabilities:rollingOuBaseline});strict.ah.push({...ahPrediction,baselineProbabilities:rollingAhBaseline});}
    }else if(index>=splitIndex)coldStartExcludedFt++;
    if(row._halfTime){
      const actualHt=actualResult(row._halfTime.home,row._halfTime.away);
      if(fullModel){
        const htOneX2=fullModel.markets.find(m=>m.periodCode==="HT"&&m.marketCode==="SOCCER_1X2_3WAY");
        const probabilities=Object.fromEntries(htOneX2.selections.map(s=>[s.selectionCode,Number(s.fairProbability)]));
        const prediction={eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),actual:actualHt,probabilities};
        walk.ht45.push({...prediction,baselineProbabilities:rollingHtBaseline});
        if(index>=splitIndex)strict.ht45.push(prediction);
      }else if(index>=splitIndex)coldStartExcludedHt45++;
      if(htHome.matchesPlayed>=3&&htAway.matchesPlayed>=3&&htHomeGoalBaseline>0&&htAwayGoalBaseline>0&&htLeagueGoalsPerTeam>0){
        const htModel=calculateSoccerFairMarkets({
          homeRating:htHome.eloRating,awayRating:htAway.eloRating,
          homeMatches:htHome.matchesPlayed,awayMatches:htAway.matchesPlayed,
          homeGoalsFor:htHome.goalsFor,homeGoalsAgainst:htHome.goalsAgainst,
          awayGoalsFor:htAway.goalsFor,awayGoalsAgainst:htAway.goalsAgainst,
          homeAdvantage:65,homeGoalBaseline:htHomeGoalBaseline,awayGoalBaseline:htAwayGoalBaseline,
          leagueGoalsPerTeam:htLeagueGoalsPerTeam,priorMatches:10
        });
        const htOneX2=htModel.markets.find(m=>m.periodCode==="FT"&&m.marketCode==="SOCCER_1X2_3WAY");
        const probabilities=Object.fromEntries(htOneX2.selections.map(s=>[s.selectionCode,Number(s.fairProbability)]));
        const prediction={eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),actual:actualHt,probabilities};
        walk.htIndependent.push({...prediction,baselineProbabilities:rollingHtBaseline});
        if(index>=splitIndex)strict.htIndependent.push(prediction);
      }else if(index>=splitIndex)coldStartExcludedHtIndependent++;
      const htElo=updateEloRatings({homeRating:htHome.eloRating,awayRating:htAway.eloRating,homeScore:row._halfTime.home,awayScore:row._halfTime.away,kFactor:24,homeAdvantage:65});
      htTeams.set(pair.home.id,{eloRating:htElo.homeRating,matchesPlayed:htHome.matchesPlayed+1,goalsFor:htHome.goalsFor+row._halfTime.home,goalsAgainst:htHome.goalsAgainst+row._halfTime.away});
      htTeams.set(pair.away.id,{eloRating:htElo.awayRating,matchesPlayed:htAway.matchesPlayed+1,goalsFor:htAway.goalsFor+row._halfTime.away,goalsAgainst:htAway.goalsAgainst+row._halfTime.home});
      rollingHt[actualHt]++;
    }
    const ftElo=updateEloRatings({homeRating:home.eloRating,awayRating:away.eloRating,homeScore:row._home,awayScore:row._away,kFactor:activeModelParameters.kFactor,homeAdvantage:activeModelParameters.homeAdvantage});
    ftTeams.set(pair.home.id,{eloRating:ftElo.homeRating,matchesPlayed:home.matchesPlayed+1,goalsFor:home.goalsFor+row._home,goalsAgainst:home.goalsAgainst+row._away});
    ftTeams.set(pair.away.id,{eloRating:ftElo.awayRating,matchesPlayed:away.matchesPlayed+1,goalsFor:away.goalsFor+row._away,goalsAgainst:away.goalsAgainst+row._home});
    rollingFt[actualFt]++;
    rollingAh[actualAsianHandicapHomeMinus075(row._home,row._away)]++;
    if(row._home+row._away>2.5)rollingOver++;else rollingUnder++;

    // A result may enter the historical state only after its receipt timestamp
    // is known. The next fixture is eligible for AH OOS prediction only when
    // the latest prior result was received before that fixture's scheduled time.
    const resultReceivedAt=Date.parse(String(row.received_at||""));
    if(!Number.isFinite(resultReceivedAt)||resultReceivedAt<=0){
      resultAvailabilityComplete=false;
    }else{
      latestResultReceivedAt=Math.max(latestResultReceivedAt,resultReceivedAt);
    }
  }
  const metricSet=(predictions)=>({
    fullTimeOneXTwo:metricRows(predictions.ft,["HOME","DRAW","AWAY"],baseline1x2.probabilities),
    fullTimeOverUnder25:metricRows(predictions.ou,["OVER","UNDER"],baselineOu.probabilities),
    fullTimeAsianHandicapHomeMinus075:metricRows(predictions.ah,AH_KEYS,baselineAh.probabilities),
    halfTimeCurrent45Percent:metricRows(predictions.ht45,["HOME","DRAW","AWAY"],baselineHt.probabilities),
    halfTimeIndependent:metricRows(predictions.htIndependent,["HOME","DRAW","AWAY"],baselineHt.probabilities)
  });
  const calibrationSet=(predictions)=>({
    fullTimeOneXTwo:calibrationSummary(calibrationRows(predictions.ft)),
    fullTimeOverUnder25:calibrationSummary(calibrationRowsOverUnder(predictions.ou)),
    fullTimeAsianHandicapHomeMinus075:calibrationSummary(calibrationRows(predictions.ah,AH_KEYS)),
    halfTimeCurrent45Percent:calibrationSummary(calibrationRows(predictions.ht45)),
    halfTimeIndependent:calibrationSummary(calibrationRows(predictions.htIndependent))
  });
  const trainingIds=new Set(training.map(row=>String(row.provider_event_id)));
  const trainingFt=walk.ft.filter(row=>trainingIds.has(String(row.eventId)));
  const trainingOu=walk.ou.filter(row=>trainingIds.has(String(row.eventId)));
  const trainingAh=walk.ah.filter(row=>trainingIds.has(String(row.eventId)));
  const oneXTwoCalibration=fitMulticlassTemperature(trainingFt,["HOME","DRAW","AWAY"]);
  const overUnderCalibration=fitBinaryPlatt(trainingOu);
  const asianHandicapCalibration=fitMulticlassTemperature(trainingAh,AH_KEYS);
  const calibratedOu=calibratePredictions(strict.ou,["OVER","UNDER"],overUnderCalibration);
  const calibratedAh=calibratePredictions(strict.ah,AH_KEYS,asianHandicapCalibration);
  let overUnderRollingBlend={fitScope:"not_run",candidatesEvaluated:0,modelWeight:1,validationSample:0};
  if(!tune){
    overUnderRollingBlend=selectOverUnderRollingBlend(
      calibratedOu,strict.ouRolling
    );
  }else if(hyperparameterTuning.fitScope==="outer-training-only-inner-chronological-validation"){
    const selected=hyperparameterTuning.selectedOverUnderRollingBlend;
    if(selected&&Number.isFinite(selected.modelWeight))overUnderRollingBlend=selected;
  }
  const blendedOu=calibratedOu.map((row,index)=>{
    const baseline=strict.ouRolling[index]?.baselineProbabilities;
    if(!baseline)throw new TypeError("INTERNAL_MODEL_OU_ROLLING_BASELINE_MISSING");
    const over=clampProbability(overUnderRollingBlend.modelWeight*row.probabilities.OVER+
      (1-overUnderRollingBlend.modelWeight)*baseline.OVER);
    return {...row,probabilities:{OVER:over,UNDER:1-over},baselineProbabilities:baseline};
  });
  const calibratedStrict={
    ft:calibratePredictions(strict.ft,["HOME","DRAW","AWAY"],oneXTwoCalibration),
    ou:blendedOu,
    ah:calibratedAh,
    ht45:strict.ht45,
    htIndependent:strict.htIndependent
  };
  const walkWindow={start:walk.ft[0]?.scheduledAt||walk.ht45[0]?.scheduledAt||null,end:walk.ft.at(-1)?.scheduledAt||walk.ht45.at(-1)?.scheduledAt||null};
  const ahDatasetFingerprint="sha256:"+createHash("sha256").update(JSON.stringify(valid.map(row=>({
    eventId:row.provider_event_id,scheduledAt:toIso(row.scheduled_at),
    home:row._home,away:row._away,receivedAt:row.received_at||null
  })))).digest("hex");
  const ahPredictionFingerprint="sha256:"+createHash("sha256").update(JSON.stringify(strictAhPredictionsByLine)).digest("hex");
  const ahModelFingerprint="sha256:"+createHash("sha256").update(JSON.stringify({
    modelVersion:INTERNAL_CALIBRATION_MODEL_VERSION,parameters:activeModelParameters,
    calibration:asianHandicapCalibration
  })).digest("hex");
  const asianHandicapByLine=buildChronologicalAhValidation(valid,strictAhPredictionsByLine,{
    lines:__asianHandicapValidator.SUPPORTED_LINES,replicates:2000
  });
  const ahPredictionProvenance={
    status:resultAvailabilityComplete&&strictAhPredictionsByLine.length>0?"VERIFIED":"UNVERIFIED_RESULT_AVAILABILITY",
    strictOutOfSample:resultAvailabilityComplete&&strictAhPredictionsByLine.length>0,
    verificationMethod:"RESULT_RECEIPT_TIME_WALK_FORWARD_V1",
    blockingReason:resultAvailabilityComplete?null:
      "At least one historical result lacks a verified received_at timestamp; strict OOS AH publication remains blocked.",
    datasetFingerprint:ahDatasetFingerprint,
    predictionFingerprint:ahPredictionFingerprint,
    modelFingerprint:ahModelFingerprint,
    trainingDataCutoff:training.reduce((latest,row)=>{
      const receivedAt=Date.parse(String(row.received_at||""));
      return Number.isFinite(receivedAt)?Math.max(latest,receivedAt):latest;
    },0)>0?new Date(training.reduce((latest,row)=>{
      const receivedAt=Date.parse(String(row.received_at||""));
      return Number.isFinite(receivedAt)?Math.max(latest,receivedAt):latest;
    },0)).toISOString():null,
    evaluatedAt:new Date().toISOString(),
    predictionCount:strictAhPredictionsByLine.length,
    modelVersion:INTERNAL_CALIBRATION_MODEL_VERSION
  };
  const metrics={
    strictOos:metricSet(strict),
    strictOosCalibrated:metricSet(calibratedStrict),
    walkForward:metricSet(walk)
  };
  const confidenceIntervals=tune?{
    method:"paired-circular-moving-block-bootstrap",
    strictOosCalibrated:{
      fullTimeOneXTwo:pairedBlockBootstrapSkillInterval(
        calibratedStrict.ft,["HOME","DRAW","AWAY"],baseline1x2.probabilities,
        {seed:0x47535431}
      ),
      fullTimeOverUnder25:pairedBlockBootstrapSkillInterval(
        calibratedStrict.ou,["OVER","UNDER"],baselineOu.probabilities,
        {seed:0x47535432}
      ),
      fullTimeAsianHandicapHomeMinus075:pairedBlockBootstrapSkillInterval(
        calibratedStrict.ah,AH_KEYS,baselineAh.probabilities,
        {seed:0x47535433}
      )
    }
  }:{
    method:"paired-circular-moving-block-bootstrap",
    status:"skipped_inner_validation"
  };
  return {
    modelParameters:{
      ...activeModelParameters,
      trainFraction,hyperparameterTuning,
      currentHtMethod:"45% of FT expected goals",
      independentHtMethod:"walk-forward first-half Elo and goal rates",
      independentHt:{homeGoalBaseline:htHomeGoalBaseline,awayGoalBaseline:htAwayGoalBaseline,leagueGoalsPerTeam:htLeagueGoalsPerTeam,priorMatches:10,homeAdvantage:65},
      oosCalibration:{fitScope:"training-only-walk-forward",fullTimeOneXTwo:oneXTwoCalibration,
        fullTimeOverUnder25:overUnderCalibration,fullTimeAsianHandicapHomeMinus075:asianHandicapCalibration,overUnderRollingBlend}
    },
    sample:{
      sourceRows:rows.length,validRows:valid.length,invalidRows:invalid.length,
      trainingRows:training.length,oosRows:oos.length,
      strictOos:{ftPredictions:strict.ft.length,overUnder25Predictions:strict.ou.length,asianHandicapHomeMinus075Predictions:strict.ah.length,halfTime45PercentPredictions:strict.ht45.length,halfTimeIndependentPredictions:strict.htIndependent.length},
      walkForward:{ftPredictions:walk.ft.length,overUnder25Predictions:walk.ou.length,asianHandicapHomeMinus075Predictions:walk.ah.length,halfTime45PercentPredictions:walk.ht45.length,halfTimeIndependentPredictions:walk.htIndependent.length},
      halfTimeScoreRows:valid.filter(row=>row._halfTime).length,
      coldStartExcludedFt,coldStartExcludedHt45,coldStartExcludedHtIndependent
    },
    oosWindow:{start:toIso(oos[0]?.scheduled_at),end:toIso(oos.at(-1)?.scheduled_at)},
    walkForwardWindow:walkWindow,
    baseline:{trainingOneXTwo:baseline1x2.probabilities,trainingOverUnder25:baselineOu.probabilities,trainingAsianHandicapHomeMinus075:baselineAh.probabilities,trainingHalfTimeOneXTwo:baselineHt.probabilities},
    metrics,
    asianHandicapByLine,
    ahPredictionProvenance,
    confidenceIntervals,
    calibration:{strictOos:calibrationSet(strict),strictOosCalibrated:calibrationSet(calibratedStrict),walkForward:calibrationSet(walk)}
  };
}

 
const MIN_PUBLICATION_STRICT_OOS_SAMPLES=200;
const REQUIRED_PUBLICATION_BOOTSTRAP_REPLICATES=2000;
const MAX_PUBLICATION_ECE=0.08;

function summarizeCalibrationReadiness(metric,calibration,interval){
  const reasons=[];
  const sample=metric?.sample;
  const brier=metric?.brierSkillScore;
  const logLoss=metric?.logLossSkillScore;
  const ece=calibration?.ece;
  const brierLower=interval?.brierSkillScore?.lower;
  const logLossLower=interval?.logLossSkillScore?.lower;
  if(!Number.isSafeInteger(sample)||sample<MIN_PUBLICATION_STRICT_OOS_SAMPLES)
    reasons.push("STRICT_OOS_SAMPLE_BELOW_200");
  if(!Number.isFinite(brier)||brier<=0)reasons.push("BRIER_SKILL_NOT_POSITIVE");
  if(!Number.isFinite(logLoss)||logLoss<=0)reasons.push("LOG_LOSS_SKILL_NOT_POSITIVE");
  if(interval?.status!=="computed"||interval?.confidenceLevel!==0.95||
     interval?.replicates!==REQUIRED_PUBLICATION_BOOTSTRAP_REPLICATES)
    reasons.push("95_PERCENT_BOOTSTRAP_EVIDENCE_UNAVAILABLE");
  if(!Number.isFinite(brierLower)||brierLower<=0)
    reasons.push("BRIER_SKILL_95_PERCENT_LOWER_BOUND_NOT_POSITIVE");
  if(!Number.isFinite(logLossLower)||logLossLower<=0)
    reasons.push("LOG_LOSS_SKILL_95_PERCENT_LOWER_BOUND_NOT_POSITIVE");
  if(!Number.isFinite(ece)||ece<0||ece>MAX_PUBLICATION_ECE)
    reasons.push("ECE_ABOVE_0_08_OR_UNAVAILABLE");
  return {
    status:reasons.length?"BLOCKED":"CALIBRATION_GATE_PASS",
    strictOosSample:Number.isSafeInteger(sample)?sample:null,
    brierSkillScore:Number.isFinite(brier)?brier:null,
    logLossSkillScore:Number.isFinite(logLoss)?logLoss:null,
    confidenceLevel:interval?.confidenceLevel??null,
    bootstrapReplicates:interval?.replicates??null,
    brierSkillLower:Number.isFinite(brierLower)?brierLower:null,
    logLossSkillLower:Number.isFinite(logLossLower)?logLossLower:null,
    ece:Number.isFinite(ece)?ece:null,
    reasons
  };
}

export function buildCompetitionScopedWalkForwardSoccerBacktest(rows,{trainFraction=DEFAULT_TRAIN_FRACTION}={}){
  if(!Array.isArray(rows))throw new TypeError("INTERNAL_MODEL_BACKTEST_INPUT_INVALID");
  const groups=new Map();let unassignedRows=0;
  for(const row of rows){
    const competitionId=String(row?.competition_id||"");
    if(!/^sr:competition:\d+$/.test(competitionId)){unassignedRows++;continue;}
    if(!groups.has(competitionId))groups.set(competitionId,[]);
    groups.get(competitionId).push(row);
  }
  const byCompetition=[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([competitionId,items])=>{
    const report=buildWalkForwardSoccerBacktest(items,{trainFraction});
    const oneXTwo=report.confidenceIntervals?.strictOosCalibrated?.fullTimeOneXTwo;
    const overUnder=report.confidenceIntervals?.strictOosCalibrated?.fullTimeOverUnder25;
    const asianHandicap=report.confidenceIntervals?.strictOosCalibrated?.fullTimeAsianHandicapHomeMinus075;
    const flattenInterval=interval=>interval?{
      status:interval.status,sample:interval.sample,replicates:interval.replicates,
      blockLength:interval.blockLength,
      brierSkillLower:interval.brierSkillScore?.lower,
      brierSkillUpper:interval.brierSkillScore?.upper,
      logLossSkillLower:interval.logLossSkillScore?.lower,
      logLossSkillUpper:interval.logLossSkillScore?.upper
    }:null;
    const asianHandicapLineReadiness=Object.fromEntries(
      (report.asianHandicapByLine?.lines||[]).map(line=>{
        const item=report.asianHandicapByLine.byLine[Number(line).toFixed(2)];
        return [Number(line).toFixed(2),summarizeCalibrationReadiness(
          item?.metrics,item?.calibration,item?.confidenceInterval
        )];
      })
    );
    return {competitionId,sample:report.sample,oosWindow:report.oosWindow,
      walkForwardWindow:report.walkForwardWindow,modelParameters:report.modelParameters,
      metrics:report.metrics,confidenceIntervals:report.confidenceIntervals,
      asianHandicapByLine:report.asianHandicapByLine,
      ahPredictionProvenance:report.ahPredictionProvenance,
      marketReadiness:{fullTimeAsianHandicapByLine:asianHandicapLineReadiness,
        fullTimeOverUnder25:summarizeCalibrationReadiness(
          report.metrics.strictOosCalibrated?.fullTimeOverUnder25,
          report.calibration.strictOosCalibrated?.fullTimeOverUnder25,
          overUnder
        ),
        fullTimeAsianHandicapHomeMinus075:summarizeCalibrationReadiness(
          report.metrics.strictOosCalibrated?.fullTimeAsianHandicapHomeMinus075,
          report.calibration.strictOosCalibrated?.fullTimeAsianHandicapHomeMinus075,
          asianHandicap
        )
      },
      bootstrapFt1x2:flattenInterval(oneXTwo),
      bootstrapOu25:flattenInterval(overUnder),
      bootstrapAhHomeMinus075:flattenInterval(asianHandicap),
      calibration:report.calibration};
  });
  return {
    modelParameters:{trainFraction,scope:"competition-isolated",crossCompetitionPooling:false},
    sample:{sourceRows:rows.length,unassignedRows,competitionCount:byCompetition.length,
      validRows:byCompetition.reduce((sum,item)=>sum+item.sample.validRows,0),
      invalidRows:byCompetition.reduce((sum,item)=>sum+item.sample.invalidRows,0),
      trainingRows:byCompetition.reduce((sum,item)=>sum+item.sample.trainingRows,0),
      oosRows:byCompetition.reduce((sum,item)=>sum+item.sample.oosRows,0)},
    byCompetition
  };
}
