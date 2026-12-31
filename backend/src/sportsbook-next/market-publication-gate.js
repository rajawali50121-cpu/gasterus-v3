export const INTERNAL_CALIBRATION_MODEL_VERSION="elo-poisson-calibrated-v3";
export const AH_INDEPENDENCE_METHOD="CHRONOLOGICAL_EMPIRICAL_GOAL_MARGIN_DISTRIBUTION_V1";
const MIN_STRICT_OOS_SAMPLES=200,MAX_ECE=0.08,MAX_CALIBRATION_AGE_MS=86400000;
const ALLOWED_MARKETS=new Set(["SOCCER_1X2_3WAY","SOCCER_TOTALS_2WAY","SOCCER_ASIAN_HANDICAP_2WAY"]);

function metricFor(report,code,lineValue){
 const metrics=report?.metrics?.strictOosCalibrated||report?.metrics?.strictOos;
 const calibration=report?.calibration?.strictOosCalibrated||report?.calibration?.strictOos;
 if(code==="SOCCER_1X2_3WAY")return {metric:metrics?.fullTimeOneXTwo,calibration:calibration?.fullTimeOneXTwo};
 if(code==="SOCCER_TOTALS_2WAY")return {metric:metrics?.fullTimeOverUnder25,calibration:calibration?.fullTimeOverUnder25};
 if(code==="SOCCER_ASIAN_HANDICAP_2WAY"){
  const line=Number(lineValue).toFixed(2);
  const item=report?.asianHandicapByLine?.byLine?.[line];
  return {metric:item?.metrics,calibration:item?.calibration,interval:item?.confidenceInterval};
 }
 return {metric:null,calibration:null};
}

export function buildInternalModelCalibrationEvidence({
 report,providerEventId,marketCode,periodCode="FT",lineValue=null,now=Date.now()
}={}){
 const code=String(marketCode||"").toUpperCase(),period=String(periodCode||"").toUpperCase();
 const validLine=code==="SOCCER_1X2_3WAY"?lineValue===null:
  code==="SOCCER_TOTALS_2WAY"?Number(lineValue)===2.5:
  code==="SOCCER_ASIAN_HANDICAP_2WAY"&&Number.isFinite(Number(lineValue))&&
   Math.abs(Number(lineValue))<=4&&Math.abs(Number(lineValue)*4-Math.round(Number(lineValue)*4))<1e-8;
 if(!Number.isFinite(now)||!/^sr:sport_event:\d+$/.test(String(providerEventId||""))||
    !ALLOWED_MARKETS.has(code)||period!=="FT"||!validLine)return null;
 // AH evidence is fail-closed until a trusted prediction-provenance manifest
 // is emitted by the strict OOS backtest. A standalone validator report or
 // legacy -0.75 metrics are not sufficient evidence.
 if(code==="SOCCER_ASIAN_HANDICAP_2WAY"){
  const provenance=report?.ahPredictionProvenance;
  if(!provenance||provenance.status!=="VERIFIED"||provenance.strictOutOfSample!==true||
     !/^sha256:[a-f0-9]{64}$/.test(String(provenance.datasetFingerprint||""))||
     !/^sha256:[a-f0-9]{64}$/.test(String(provenance.predictionFingerprint||""))||
     !/^sha256:[a-f0-9]{64}$/.test(String(provenance.modelFingerprint||""))||
     !Number.isFinite(Date.parse(String(provenance.trainingDataCutoff||"")))||
     !Number.isFinite(Date.parse(String(provenance.evaluatedAt||"")))||
     Date.parse(provenance.trainingDataCutoff)>=Date.parse(provenance.evaluatedAt))return null;
 }
 const {metric,calibration,interval:ahInterval}=metricFor(report,code,lineValue);
 const sampleSize=Number(metric?.sample),brierSkillScore=Number(metric?.brierSkillScore);
 const logLossSkillScore=Number(metric?.logLossSkillScore),ece=Number(calibration?.ece);
 const intervalKey=code==="SOCCER_1X2_3WAY"?"fullTimeOneXTwo":
  code==="SOCCER_TOTALS_2WAY"?"fullTimeOverUnder25":"fullTimeAsianHandicapHomeMinus075";
 const interval=code==="SOCCER_ASIAN_HANDICAP_2WAY"?ahInterval:
  report?.confidenceIntervals?.strictOosCalibrated?.[intervalKey];
 const brierSkillLower=Number(interval?.brierSkillScore?.lower);
 const logLossSkillLower=Number(interval?.logLossSkillScore?.lower);
 if(interval?.status!=="computed"||interval?.confidenceLevel!==0.95||interval?.replicates!==2000||
    !Number.isFinite(brierSkillLower)||brierSkillLower<=0||
    !Number.isFinite(logLossSkillLower)||logLossSkillLower<=0)return null;
 if(!Number.isSafeInteger(sampleSize)||sampleSize<MIN_STRICT_OOS_SAMPLES||
    !Number.isFinite(brierSkillScore)||brierSkillScore<=0||
    !Number.isFinite(logLossSkillScore)||logLossSkillScore<=0||
    !Number.isFinite(ece)||ece<0||ece>MAX_ECE)return null;
 return {
  source:"GASTERUS_INTERNAL_CALIBRATION",competitionId:"sr:competition:17",
  providerEventId,marketCode:code,periodCode:period,
  lineValue:lineValue===null?null:Number(lineValue),sampleSize,brierSkillScore,logLossSkillScore,
  brierSkillLower,logLossSkillLower,confidenceLevel:0.95,bootstrapReplicates:2000,ece,
  independenceMethod:code==="SOCCER_ASIAN_HANDICAP_2WAY"?AH_INDEPENDENCE_METHOD:null,
  provenanceStatus:code==="SOCCER_ASIAN_HANDICAP_2WAY"?"VERIFIED":null,
  datasetFingerprint:code==="SOCCER_ASIAN_HANDICAP_2WAY"?report.ahPredictionProvenance.datasetFingerprint:null,
  predictionFingerprint:code==="SOCCER_ASIAN_HANDICAP_2WAY"?report.ahPredictionProvenance.predictionFingerprint:null,
  modelFingerprint:code==="SOCCER_ASIAN_HANDICAP_2WAY"?report.ahPredictionProvenance.modelFingerprint:null,
  evaluatedAt:new Date(now).toISOString(),validUntil:new Date(now+MAX_CALIBRATION_AGE_MS).toISOString(),
  modelVersion:INTERNAL_CALIBRATION_MODEL_VERSION
 };
}

export function evaluateMarketPublicationGate({
 publicationEnabled=false,internalCalibrationEvidence=null,expectedMarket=null,now=Date.now()
}={}){
 if(publicationEnabled!==true)return {allowed:false,reason:"MARKET_PUBLICATION_FLAG_DISABLED"};
 const e=internalCalibrationEvidence;
 if(!Number.isFinite(now)||!e||typeof e!=="object"||Array.isArray(e))
  return {allowed:false,reason:"INTERNAL_MODEL_CALIBRATION_UNAVAILABLE"};
 const code=String(e.marketCode||"").toUpperCase(),period=String(e.periodCode||"").toUpperCase();
 const evaluatedAt=Date.parse(String(e.evaluatedAt||"")),validUntil=Date.parse(String(e.validUntil||""));
 const line=e.lineValue==null?null:Number(e.lineValue);
 const identity=Boolean(expectedMarket)&&e.providerEventId===expectedMarket.providerEventId&&
  code===String(expectedMarket.marketCode||"").toUpperCase()&&
  period===String(expectedMarket.periodCode||"").toUpperCase()&&
  line===(expectedMarket.lineValue==null?null:Number(expectedMarket.lineValue));
 const valid=e.source==="GASTERUS_INTERNAL_CALIBRATION"&&
  e.competitionId==="sr:competition:17"&&/^sr:sport_event:\d+$/.test(String(e.providerEventId||""))&&
  ALLOWED_MARKETS.has(code)&&period==="FT"&&identity&&
  Number.isSafeInteger(e.sampleSize)&&e.sampleSize>=MIN_STRICT_OOS_SAMPLES&&
  Number.isFinite(e.brierSkillScore)&&e.brierSkillScore>0&&
  Number.isFinite(e.logLossSkillScore)&&e.logLossSkillScore>0&&
  e.confidenceLevel===0.95&&e.bootstrapReplicates===2000&&
  Number.isFinite(e.brierSkillLower)&&e.brierSkillLower>0&&
  Number.isFinite(e.logLossSkillLower)&&e.logLossSkillLower>0&&
  Number.isFinite(e.ece)&&e.ece>=0&&e.ece<=MAX_ECE&&
  e.modelVersion===INTERNAL_CALIBRATION_MODEL_VERSION&&
  Number.isFinite(evaluatedAt)&&evaluatedAt<=now+60000&&evaluatedAt>=now-MAX_CALIBRATION_AGE_MS&&
  Number.isFinite(validUntil)&&validUntil>now+30000&&validUntil>evaluatedAt&&
  validUntil-evaluatedAt<=MAX_CALIBRATION_AGE_MS+60000&&
  (code!=="SOCCER_TOTALS_2WAY"||line===2.5)&&
  (code!=="SOCCER_1X2_3WAY"||line===null)&&
  (code!=="SOCCER_ASIAN_HANDICAP_2WAY"||
   (Number.isFinite(line)&&Math.abs(line)<=4&&
     Math.abs(line*4-Math.round(line*4))<1e-8&&e.independenceMethod===AH_INDEPENDENCE_METHOD&&
     e.provenanceStatus==="VERIFIED"&&
     /^sha256:[a-f0-9]{64}$/.test(String(e.datasetFingerprint||""))&&
     /^sha256:[a-f0-9]{64}$/.test(String(e.predictionFingerprint||""))&&
     /^sha256:[a-f0-9]{64}$/.test(String(e.modelFingerprint||""))));
 if(!valid)return {allowed:false,reason:"INTERNAL_MODEL_CALIBRATION_NOT_MET"};
 return {
  allowed:true,evidence:"GASTERUS_INTERNAL_CALIBRATION",sampleSize:e.sampleSize,
  brierSkillScore:e.brierSkillScore,logLossSkillScore:e.logLossSkillScore,
  brierSkillLower:e.brierSkillLower,logLossSkillLower:e.logLossSkillLower,
  confidenceLevel:e.confidenceLevel,bootstrapReplicates:e.bootstrapReplicates,ece:e.ece,
  independenceMethod:e.independenceMethod??null
 };
}
