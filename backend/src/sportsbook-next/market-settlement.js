import { splitAsianHandicapLine } from "./asian-handicap.js";

const RESULT=Object.freeze({
  WIN:"win",HALF_WIN:"half-win",PUSH:"push",
  HALF_LOSS:"half-loss",LOSE:"lose",VOID:"void"
});

function validateOdds(odds) {
  if(!Number.isFinite(odds)||odds<=1||odds>1000) throw new TypeError("SETTLEMENT_ODDS_INVALID");
}
function validateScore(homeScore,awayScore) {
  if(!Number.isSafeInteger(homeScore)||homeScore<0||
     !Number.isSafeInteger(awayScore)||awayScore<0) throw new TypeError("SETTLEMENT_FINAL_SCORE_INVALID");
}
function classifyMargin(margin) {
  return margin>0?RESULT.WIN:margin===0?RESULT.PUSH:RESULT.LOSE;
}
function combineLegs(legs) {
  if(legs.length===1)return legs[0];
  const wins=legs.filter(x=>x===RESULT.WIN).length;
  const pushes=legs.filter(x=>x===RESULT.PUSH).length;
  const losses=legs.filter(x=>x===RESULT.LOSE).length;
  if(wins===2)return RESULT.WIN;
  if(losses===2)return RESULT.LOSE;
  if(wins===1&&pushes===1)return RESULT.HALF_WIN;
  if(losses===1&&pushes===1)return RESULT.HALF_LOSS;
  if(pushes===2)return RESULT.PUSH;
  throw new Error("SETTLEMENT_LEG_COMBINATION_INVALID");
}
function payoutMultiplier(result,odds) {
  switch(result) {
    case RESULT.WIN:return odds;
    case RESULT.HALF_WIN:return (odds+1)/2;
    case RESULT.PUSH:return 1;
    case RESULT.HALF_LOSS:return 0.5;
    case RESULT.LOSE:return 0;
    case RESULT.VOID:return 1;
    default:throw new Error("SETTLEMENT_RESULT_INVALID");
  }
}
function splitTotalLine(line) {
  if(!Number.isFinite(line)||line<=0||line>20||
     Math.abs(line*4-Math.round(line*4))>1e-8)return null;
  const quarter=Math.abs(Math.abs(line*2)-Math.round(Math.abs(line*2)))>1e-8;
  return quarter?[Number((line-0.25).toFixed(4)),Number((line+0.25).toFixed(4))]:[line];
}
function settle({odds,homeScore,awayScore,voided=false,market,selection,line,scoreMode}) {
  validateOdds(odds);
  if(voided===true)return {result:RESULT.VOID,payoutMultiplier:1,legs:[]};
  validateScore(homeScore,awayScore);
  const legs=market==="AH"?splitAsianHandicapLine(line):splitTotalLine(line);
  if(!legs)throw new TypeError("SETTLEMENT_LINE_INVALID");
  if(!["home","away","over","under"].includes(selection)||
     (market==="AH"&&!["home","away"].includes(selection))||
     (market==="OU"&&!["over","under"].includes(selection))) {
    throw new TypeError("SETTLEMENT_SELECTION_INVALID");
  }
  const legResults=legs.map(leg=>{
    const adjusted=market==="AH"
      ? (selection==="home"?homeScore-awayScore+leg:awayScore-homeScore+leg)
      : selection==="over"?homeScore+awayScore-leg:leg-homeScore-awayScore;
    return classifyMargin(adjusted);
  });
  const result=combineLegs(legResults);
  return {result,payoutMultiplier:payoutMultiplier(result,odds),legs:legResults,
    scoreMode:scoreMode??"caller-supplied"};
}

/**
 * Pure model-only AH settlement. Line is signed from the selected team's
 * perspective; quarter lines split stake equally across adjacent half lines.
 * Scores are caller-supplied (normally full-time or a selected period).
 * No ledger or production settlement side effects occur here.
 */
export function settleAsianHandicap({line,selection,odds,homeScore,awayScore,voided=false,scoreMode}) {
  if(!Number.isFinite(line)||Math.abs(line)>4||
     Math.abs(line*4-Math.round(line*4))>1e-8)throw new TypeError("SETTLEMENT_LINE_INVALID");
  return settle({line,selection,odds,homeScore,awayScore,voided,market:"AH",scoreMode});
}

/**
 * Pure model-only totals settlement. Quarter lines split stake equally across
 * adjacent half-goal lines. Scores can represent normal-time or period totals.
 */
export function settleOverUnder({line,selection,odds,homeScore,awayScore,voided=false,scoreMode}) {
  if(!Number.isFinite(line)||line<=0||line>20||
     Math.abs(line*4-Math.round(line*4))>1e-8)throw new TypeError("SETTLEMENT_LINE_INVALID");
  return settle({line,selection,odds,homeScore,awayScore,voided,market:"OU",scoreMode});
}

export const AsianSettlementResult=RESULT;
