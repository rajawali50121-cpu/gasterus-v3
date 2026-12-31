const STATES=Object.freeze(["FULL_WIN","HALF_WIN","PUSH","HALF_LOSS","FULL_LOSS"]);
const SUPPORTED_LINES=Object.freeze(Array.from({length:33},(_,index)=>Number((-4+index*0.25).toFixed(2))));
const EPSILON=1e-12;
const clampProbability=value=>Math.min(1-EPSILON,Math.max(EPSILON,value));
const lineKey=value=>Number(value).toFixed(2);

function normalizeLine(value){
 const line=typeof value==="number"?value:
  typeof value==="string"&&/^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)$/.test(value.trim())?Number(value.trim()):NaN;
 if(!Number.isFinite(line)||Math.abs(line)>4||Math.abs(line*4-Math.round(line*4))>1e-8)
  throw new TypeError("AH_VALIDATOR_LINE_INVALID");
 return Math.round(line*4);
}

export function classifyAhSettlementState(homeScore,awayScore,lineValue){
 if(!Number.isSafeInteger(homeScore)||homeScore<0||!Number.isSafeInteger(awayScore)||awayScore<0)
  throw new TypeError("AH_VALIDATOR_SCORE_INVALID");
 const quarterLine=normalizeLine(lineValue),margin=(homeScore-awayScore)*4;
 const parts=quarterLine%2===0?[quarterLine]:[quarterLine-1,quarterLine+1];
 const results=parts.map(part=>Math.sign(margin+part));
 if(results.length===1)return results[0]>0?"FULL_WIN":results[0]<0?"FULL_LOSS":"PUSH";
 if(results[0]>0&&results[1]>0)return "FULL_WIN";
 if(results[0]<0&&results[1]<0)return "FULL_LOSS";
 if(results.includes(0)&&results.some(value=>value>0))return "HALF_WIN";
 if(results.includes(0)&&results.some(value=>value<0))return "HALF_LOSS";
 throw new TypeError("AH_VALIDATOR_SPLIT_STATE_INVALID");
}

function validProbabilityVector(probabilities){
 if(!probabilities||typeof probabilities!=="object"||Array.isArray(probabilities))return false;
 const values=STATES.map(key=>Number(probabilities[key]));
 return values.every(value=>Number.isFinite(value)&&value>=0&&value<=1)&&
  Math.abs(values.reduce((sum,value)=>sum+value,0)-1)<=1e-6;
}

function scoreRows(rows){
 let brier=0,logLoss=0,baselineBrier=0,baselineLogLoss=0;
 for(const row of rows){
  const actual=STATES.indexOf(row.actual);
  const model=STATES.map(key=>row.probabilities[key]);
  const baseline=STATES.map(key=>row.baselineProbabilities[key]);
  brier+=model.reduce((sum,value,index)=>sum+(value-(index===actual?1:0))**2,0);
  baselineBrier+=baseline.reduce((sum,value,index)=>sum+(value-(index===actual?1:0))**2,0);
  logLoss-=Math.log(clampProbability(model[actual]));
  baselineLogLoss-=Math.log(clampProbability(baseline[actual]));
 }
 const count=rows.length;
 if(!count)return {sample:0,brier:null,logLoss:null,baselineBrier:null,baselineLogLoss:null,brierSkillScore:null,logLossSkillScore:null};
 brier/=count;baselineBrier/=count;logLoss/=count;baselineLogLoss/=count;
 if(!(baselineBrier>0&&baselineLogLoss>0))
  throw new TypeError("AH_VALIDATOR_BASELINE_SCORE_INVALID");
 return {
  sample:count,brier:Number(brier.toFixed(6)),logLoss:Number(logLoss.toFixed(6)),
  baselineBrier:Number(baselineBrier.toFixed(6)),baselineLogLoss:Number(baselineLogLoss.toFixed(6)),
  brierSkillScore:Number((1-brier/baselineBrier).toFixed(6)),
  logLossSkillScore:Number((1-logLoss/baselineLogLoss).toFixed(6))
 };
}

function calibration(rows,bins=10){
 if(!rows.length)return {ece:null,bins:[]};
 const buckets=Array.from({length:bins},()=>({count:0,predicted:0,observed:0}));
 for(const state of STATES){
  for(const row of rows){
   const probability=row.probabilities[state];
   const index=Math.min(bins-1,Math.floor(clampProbability(probability)*bins));
   const bucket=buckets[index];bucket.count++;bucket.predicted+=probability;
   bucket.observed+=row.actual===state?1:0;
  }
 }
 let ece=0,total=rows.length*STATES.length;
 const output=buckets.map((bucket,index)=>{
  if(!bucket.count)return {bin:index,count:0,meanPredicted:null,observedRate:null};
  const meanPredicted=bucket.predicted/bucket.count,observedRate=bucket.observed/bucket.count;
  ece+=bucket.count/total*Math.abs(meanPredicted-observedRate);
  return {bin:index,count:bucket.count,meanPredicted:Number(meanPredicted.toFixed(4)),
   observedRate:Number(observedRate.toFixed(4))};
 });
 return {ece:Number(ece.toFixed(6)),bins:output,method:"multiclass-equal-width-expected-calibration-error"};
}

function bootstrap(rows,{replicates=2000,seed=0x41485631}={}){
 if(rows.length<30)return {method:"paired-circular-moving-block-bootstrap",status:"insufficient_sample",
  sample:rows.length,replicates:0,requestedReplicates:replicates,confidenceLevel:0.95,
  brierSkillScore:{lower:null,upper:null},logLossSkillScore:{lower:null,upper:null}};
 let state=seed>>>0;
 const random=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/0x100000000;};
 const blockLength=Math.max(2,Math.ceil(Math.cbrt(rows.length))),brier=[],logLoss=[];
 for(let iteration=0;iteration<replicates;iteration++){
  const sample=[];
  while(sample.length<rows.length){
   const start=Math.floor(random()*rows.length);
   for(let offset=0;offset<blockLength&&sample.length<rows.length;offset++)
    sample.push(rows[(start+offset)%rows.length]);
  }
  const metrics=scoreRows(sample);
  brier.push(metrics.brierSkillScore);logLoss.push(metrics.logLossSkillScore);
 }
 const interval=values=>{
  values.sort((a,b)=>a-b);
  return {lower:Number(values[Math.floor((replicates-1)*0.025)].toFixed(6)),
   upper:Number(values[Math.ceil((replicates-1)*0.975)].toFixed(6))};
 };
 return {method:"paired-circular-moving-block-bootstrap",status:"computed",sample:rows.length,
  replicates,blockLength,confidenceLevel:0.95,brierSkillScore:interval(brier),logLossSkillScore:interval(logLoss),
  dependenceAssumption:"contiguous chronological blocks preserve local serial dependence"};
}

export function buildChronologicalAhValidation(rows,predictions,{lines=SUPPORTED_LINES,replicates=2000}={}){
 if(!Array.isArray(rows)||!Array.isArray(predictions)||!Array.isArray(lines))
  throw new TypeError("AH_VALIDATOR_INPUT_INVALID");
 const ordered=[...rows].sort((a,b)=>Date.parse(a?.scheduled_at)-Date.parse(b?.scheduled_at));
 const predictionByEvent=new Map(predictions.map(item=>[String(item?.eventId||""),item]));
 let invalidPredictionProvenance=0;
 const histories=new Map(lines.map(line=>[lineKey(line),Object.fromEntries(STATES.map(key=>[key,1]))]));
 const samples=new Map(lines.map(line=>[lineKey(line),[]]));
 const seen=new Set();
 for(const row of ordered){
  const eventId=String(row?.provider_event_id||"");
  const home=Number(row?.home_score),away=Number(row?.away_score);
  if(!eventId||seen.has(eventId)||!Number.isSafeInteger(home)||home<0||
     !Number.isSafeInteger(away)||away<0||!Number.isFinite(Date.parse(row?.scheduled_at)))continue;
  seen.add(eventId);
  const prediction=predictionByEvent.get(eventId);
  const scheduledAt=Date.parse(row.scheduled_at);
  const predictionAt=Date.parse(String(prediction?.predictionGeneratedAt||""));
  const trainingThrough=Date.parse(String(prediction?.trainingDataThrough||""));
  const predictionProvenanceValid=Boolean(prediction)&&
   prediction.modelVersion==="elo-poisson-calibrated-v3"&&
   Number.isFinite(predictionAt)&&Number.isFinite(trainingThrough)&&
   trainingThrough<predictionAt&&predictionAt<scheduledAt;
  if(prediction&&!predictionProvenanceValid)invalidPredictionProvenance++;
  for(const line of lines){
   const key=lineKey(line),counts=histories.get(key);
   const actual=classifyAhSettlementState(home,away,line);
   if(predictionProvenanceValid){
    const probabilities=prediction.probabilitiesByLine?.[key];
    if(validProbabilityVector(probabilities)){
     const total=STATES.reduce((sum,state)=>sum+counts[state],0);
     const baselineProbabilities=Object.fromEntries(STATES.map(state=>[state,counts[state]/total]));
     samples.get(key).push({eventId,scheduledAt:row.scheduled_at,actual,
      probabilities:Object.fromEntries(STATES.map(state=>[state,Number(probabilities[state])])),
      baselineProbabilities});
    }
   }
   counts[actual]++;
  }
 }
 const byLine={};
 for(const line of lines){
  const key=lineKey(line),sample=samples.get(key),metrics=scoreRows(sample);
  byLine[key]={lineValue:Number(line),independenceMethod:"CHRONOLOGICAL_EMPIRICAL_GOAL_MARGIN_DISTRIBUTION_V1",
   sample:metrics.sample,metrics,calibration:calibration(sample),
   confidenceInterval:bootstrap(sample,{replicates,seed:(0x41485631^Math.round((Number(line)+4)*4))>>>0})};
 }
 return {method:"independent-chronological-empirical-ah-validator-v1",
  independenceMethod:"CHRONOLOGICAL_EMPIRICAL_GOAL_MARGIN_DISTRIBUTION_V1",
  provenanceStatus:"UNVERIFIED_RESULT_AVAILABILITY",
  temporalValidation:"scheduled_order_only_result_availability_unverified",
  invalidPredictionProvenance,outcomeStates:[...STATES],lines:lines.map(Number),byLine};
}

export const __asianHandicapValidator={STATES,SUPPORTED_LINES,lineKey};
