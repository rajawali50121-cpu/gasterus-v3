import {
  buildPoissonScoreMatrix,
  calculateAsianSettlementProbabilities,
  calculateSoccerFairMarkets,
  updateEloRatings
} from "./internal-soccer-model.js";
import { parseInternalModelTeamPair } from "./internal-model-replay.js";

const DEFAULT_TRAIN_FRACTION = 0.7;
const clampProbability = value => Math.min(1 - 1e-12, Math.max(1e-12, value));
const actualResult = (home, away) => home > away ? "HOME" : home < away ? "AWAY" : "DRAW";

function metricRows(predictions, keys, baselineProbabilities) {
  if (!predictions.length) return { sample: 0, brier: null, logLoss: null, baselineBrier: null, baselineLogLoss: null, brierSkillScore: null, logLossSkillScore: null };
  let brier=0,logLoss=0,baselineBrier=0,baselineLogLoss=0;
  for(const row of predictions){
    const actualIndex=keys.indexOf(row.actual);
    const probabilities=keys.map(key=>row.probabilities[key]);
    const baseline=keys.map(key=>baselineProbabilities[key]);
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

function calibrationSummary(rows, bins=10){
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

function poissonProbabilities(mean){
  const values=Array.from({length:13},(_,goal)=>{
    let factorial=1;for(let i=2;i<=goal;i++)factorial*=i;
    return Math.exp(-mean)*(mean**goal)/factorial;
  });
  const total=values.reduce((sum,value)=>sum+value,0);
  return values.map(value=>value/total);
}

export function buildWalkForwardSoccerBacktest(rows,{trainFraction=DEFAULT_TRAIN_FRACTION}={}){
  if(!Array.isArray(rows)||!Number.isFinite(trainFraction)||trainFraction<0.5||trainFraction>=0.9)
    throw new TypeError("INTERNAL_MODEL_BACKTEST_INPUT_INVALID");
  const ordered=[...rows].sort((a,b)=>{
    const delta=Date.parse(a?.scheduled_at)-Date.parse(b?.scheduled_at);
    return Number.isFinite(delta)&&delta!==0?delta:String(a?.provider_event_id||"").localeCompare(String(b?.provider_event_id||""));
  });
  const valid=[],invalid=[];
  const seen=new Set();
  for(const row of ordered){
    const pair=parseInternalModelTeamPair(row);
    const id=String(row?.provider_event_id||"");
    const home=Number(row?.home_score),away=Number(row?.away_score);
    if(!id||seen.has(id)||!Number.isFinite(Date.parse(row?.scheduled_at))||
       !Number.isSafeInteger(home)||home<0||!Number.isSafeInteger(away)||away<0||!pair){
      invalid.push(id||"unknown");continue;
    }
    seen.add(id);valid.push({...row,_home:home,_away:away,_pair:pair});
  }
  const splitIndex=Math.floor(valid.length*trainFraction);
  const training=valid.slice(0,splitIndex),oos=valid.slice(splitIndex);
  const trainOutcomeCounts={HOME:1,DRAW:1,AWAY:1};
  let trainOver=1,trainUnder=1;
  for(const row of training){
    trainOutcomeCounts[actualResult(row._home,row._away)]++;
    if(row._home+row._away>2.5)trainOver++;else trainUnder++;
  }
  const trainTotal=Object.values(trainOutcomeCounts).reduce((sum,value)=>sum+value,0);
  const baseline1x2=Object.fromEntries(Object.entries(trainOutcomeCounts).map(([key,value])=>[key,value/trainTotal]));
  const baselineOver=trainOver/(trainOver+trainUnder),baselineUnder=1-baselineOver;
  const teamState=new Map(),predictions1x2=[],predictionsOu=[],coldStartExcluded=0;
  const stateFor=(team)=>teamState.get(team.id)||{eloRating:1500,matchesPlayed:0,goalsFor:0,goalsAgainst:0};
  const trainStart=valid[0]?.scheduled_at||null,trainEnd=training.at(-1)?.scheduled_at||null;
  for(let index=0;index<valid.length;index++){
    const row=valid[index],pair=row._pair,home=stateFor(pair.home),away=stateFor(pair.away);
    if(index>=splitIndex){
      if(home.matchesPlayed>=3&&away.matchesPlayed>=3){
        const model=calculateSoccerFairMarkets({
          homeRating:home.eloRating,awayRating:away.eloRating,
          homeMatches:home.matchesPlayed,awayMatches:away.matchesPlayed,
          homeGoalsFor:home.goalsFor,homeGoalsAgainst:home.goalsAgainst,
          awayGoalsFor:away.goalsFor,awayGoalsAgainst:away.goalsAgainst,
          homeAdvantage:65,homeGoalBaseline:1.45,awayGoalBaseline:1.15
        });
        const oneX2=model.markets.find(m=>m.periodCode==="FT"&&m.marketCode==="SOCCER_1X2_3WAY");
        const probabilities=Object.fromEntries(oneX2.selections.map(s=>[s.selectionCode,Number(s.fairProbability)]));
        const actual=actualResult(row._home,row._away);
        predictions1x2.push({eventId:row.provider_event_id,scheduledAt:row.scheduled_at,actual,probabilities});
        const matrix=buildPoissonScoreMatrix(model.expectedHomeGoals,model.expectedAwayGoals);
        const totals=calculateAsianSettlementProbabilities(matrix,{marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.5});
        const overProbability=Number(totals.first.fairProbability);
        predictionsOu.push({eventId:row.provider_event_id,scheduledAt:row.scheduled_at,actual:row._home+row._away>2.5?"OVER":"UNDER",probabilities:{OVER:overProbability,UNDER:1-overProbability}});
      }else coldStartExcluded++;
    }
    const elo=updateEloRatings({homeRating:home.eloRating,awayRating:away.eloRating,homeScore:row._home,awayScore:row._away,kFactor:24,homeAdvantage:65});
    teamState.set(pair.home.id,{eloRating:elo.homeRating,matchesPlayed:home.matchesPlayed+1,goalsFor:home.goalsFor+row._home,goalsAgainst:home.goalsAgainst+row._away});
    teamState.set(pair.away.id,{eloRating:elo.awayRating,matchesPlayed:away.matchesPlayed+1,goalsFor:away.goalsFor+row._away,goalsAgainst:away.goalsAgainst+row._home});
  }
  const oneXTwoMetrics=metricRows(predictions1x2,["HOME","DRAW","AWAY"],baseline1x2);
  const ouMetrics=metricRows(predictionsOu,["OVER","UNDER"],{OVER:baselineOver,UNDER:baselineUnder});
  const calibrationRows1x2=predictions1x2.flatMap(row=>["HOME","DRAW","AWAY"].map(key=>({probability:row.probabilities[key],observed:row.actual===key?1:0})));
  const calibrationRowsOu=predictionsOu.map(row=>({probability:row.probabilities.OVER,observed:row.actual==="OVER"?1:0}));
  return {
    modelParameters:{homeAdvantage:65,kFactor:24,homeGoalBaseline:1.45,awayGoalBaseline:1.15,leagueGoalsPerTeamPrior:1.30,priorMatches:10,trainFraction},
    sample:{sourceRows:rows.length,validRows:valid.length,invalidRows:invalid.length,trainingRows:training.length,oosRows:oos.length,oosPredictions:predictions1x2.length,coldStartExcluded},
    oosWindow:{start:oos[0]?.scheduled_at||null,end:oos.at(-1)?.scheduled_at||null,firstPrediction:predictions1x2[0]?.scheduledAt||null,lastPrediction:predictions1x2.at(-1)?.scheduledAt||null},
    baseline:{oneXTwo:baseline1x2,overUnder25:{OVER:Number(baselineOver.toFixed(6)),UNDER:Number(baselineUnder.toFixed(6))}},
    metrics:{oneXTwo:oneXTwoMetrics,overUnder25:ouMetrics},
    calibration:{oneXTwo:calibrationSummary(calibrationRows1x2),overUnder25:calibrationSummary(calibrationRowsOu)}
  };
}
