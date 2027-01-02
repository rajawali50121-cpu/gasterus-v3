const STATES=Object.freeze({OPEN:"open",SUSPENDED:"suspended",CLOSED:"closed"});
const SUSPEND_INCIDENTS=new Set(["GOAL","RED_CARD","VAR","PENALTY","BETSTOP","UNKNOWN_INCIDENT"]);
const LIVE_STATUSES=new Set(["started","live","suspended","interrupted"]);

function validLimit(value) {
  return Number.isSafeInteger(value)&&value>0;
}
export function createMarketRiskState({
  marketId,marketType="pre_match",limitStakePerMarket,limitStakePerOutcome,
  acceptingBets=STATES.OPEN
}) {
  if(typeof marketId!=="string"||!marketId.trim()||
     !["pre_match","in_play"].includes(marketType)||
     !validLimit(limitStakePerMarket)||
     !limitStakePerOutcome||typeof limitStakePerOutcome!=="object"||
     Array.isArray(limitStakePerOutcome)||
     Object.entries(limitStakePerOutcome).some(([key,value])=>!key||!validLimit(value))||
     !Object.values(STATES).includes(acceptingBets)) {
    throw new TypeError("MARKET_RISK_STATE_INVALID");
  }
  return {
    marketId,marketType,limitStakePerMarket,
    limitStakePerOutcome:{...limitStakePerOutcome},
    acceptingBets,
    activeBetstopKeys:[],
    betstopCount:0,
    reason:null,
    ended:false
  };
}

export function validateMarketRiskStake(state,{outcome,stake}) {
  if(!state||!Object.values(STATES).includes(state.acceptingBets)) {
    throw new TypeError("MARKET_RISK_STATE_INVALID");
  }
  if(!Number.isSafeInteger(stake)||stake<=0) return {allowed:false,reason:"STAKE_INVALID"};
  if(state.acceptingBets!=="open") return {allowed:false,reason:"MARKET_NOT_OPEN"};
  const outcomeLimit=state.limitStakePerOutcome?.[outcome];
  if(!validLimit(outcomeLimit)) return {allowed:false,reason:"OUTCOME_LIMIT_MISSING"};
  if(stake>state.limitStakePerMarket) return {allowed:false,reason:"MARKET_STAKE_LIMIT"};
  if(stake>outcomeLimit) return {allowed:false,reason:"OUTCOME_STAKE_LIMIT"};
  return {allowed:true,reason:null};
}

/**
 * Pure risk-state transition. It only computes a model state and never places,
 * accepts, reserves, or settles a bet. Timeline sourceEventKey is the
 * idempotency identity for a single betstop incident.
 */
export function applyMarketRiskEvent(state,event={}) {
  if(!state||!Object.values(STATES).includes(state.acceptingBets)) {
    throw new TypeError("MARKET_RISK_STATE_INVALID");
  }
  const type=String(event.type??"").trim().toLowerCase();
  const incident=String(event.incidentType??"").trim().toUpperCase();
  const status=String(event.eventStatus??"").trim().toLowerCase();
  if(state.ended||state.acceptingBets===STATES.CLOSED) return {state,changed:false,duplicate:false};
  if(["ended","closed","cancelled","abandoned"].includes(status)||type==="ended") {
    const next={...state,acceptingBets:STATES.CLOSED,ended:true,reason:"EVENT_ENDED"};
    return {state:next,changed:next!==state,duplicate:false};
  }
  if(type==="kickoff"||(state.marketType==="pre_match"&&["started","live"].includes(status))) {
    const nextStatus=state.marketType==="pre_match"?STATES.CLOSED:STATES.SUSPENDED;
    const next={...state,acceptingBets:nextStatus,
      ended:false,reason:state.marketType==="pre_match"?"KICKOFF_PREMATCH_CLOSED":"KICKOFF_LIVE_SUSPENDED"};
    return {state:next,changed:true,duplicate:false};
  }
  if(SUSPEND_INCIDENTS.has(incident)||type==="betstop") {
    const sourceKey=String(event.sourceEventKey??"").trim();
    if(sourceKey&&state.activeBetstopKeys.includes(sourceKey)) {
      return {state,changed:false,duplicate:true};
    }
    const key=sourceKey||[incident||"BETSTOP",event.timelineEventId??event.occurredAt??"unkeyed"].join(":");
    const next={...state,acceptingBets:STATES.SUSPENDED,reason:incident||"BETSTOP",
      activeBetstopKeys:[...state.activeBetstopKeys,key],betstopCount:state.betstopCount+1};
    return {state:next,changed:true,duplicate:false};
  }
  if(type==="resume"&&LIVE_STATUSES.has(status)&&state.acceptingBets===STATES.SUSPENDED) {
    const next={...state,acceptingBets:STATES.OPEN,reason:null};
    return {state:next,changed:true,duplicate:false};
  }
  return {state,changed:false,duplicate:false};
}

export const MarketRiskAcceptingBets=STATES;
