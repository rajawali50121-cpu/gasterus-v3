// FT 1X2 is the minimum fixture coverage. AH and O/U are independently gated.
const REQUIRED_MARKETS=Object.freeze([{periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",outcomes:["home","draw","away"],lineType:"none"}]);
const MARKET_REQUIREMENTS=Object.freeze({
 SOCCER_1X2_3WAY:{outcomes:["home","draw","away"],lineType:"none"},
 SOCCER_ASIAN_HANDICAP_2WAY:{outcomes:["home_handicap","away_handicap"],lineType:"handicap"},
 SOCCER_TOTALS_2WAY:{outcomes:["over","under"],lineType:"total"}
});
function validMarketLine(market,type){
 if(type==="none")return market.lineValue==null;
 const line=Number(market.lineValue);
 if(!Number.isFinite(line)||Math.abs(line*4-Math.round(line*4))>1e-8)return false;
 return type==="handicap"?Math.abs(line)<=4:line>0&&line<=20;
}
function hasRequiredOutcomes(market,types){
 return (market.books||[]).some(book=>types.every(type=>(book.outcomes||[]).some(outcome=>
  outcome.type===type&&outcome.bettable===true&&Number.isFinite(Number(outcome.oddsDecimal))&&
  Number(outcome.oddsDecimal)>1&&Number(outcome.oddsDecimal)<1000)));
}
function isCompleteActiveMarket(market,now){
 const requirement=MARKET_REQUIREMENTS[market?.marketCode];
 return Boolean(requirement)&&market.periodCode==="FT"&&market.isActive===true&&
  Date.parse(String(market.oddsExpiresAt||""))>now&&validMarketLine(market,requirement.lineType)&&
  hasRequiredOutcomes(market,requirement.outcomes);
}
function filterCompleteBettableMarkets(markets,now){return (markets||[]).filter(m=>isCompleteActiveMarket(m,now));}
function isPrematchDisplayEligible(event,now){
 if(!event||event.startTimeConfirmed!==true||event.betstopActive===true||event.replacedBy)return false;
 const status=String(event.status||"").toLowerCase(),scheduledAt=Date.parse(String(event.scheduled||""));
 return ["not_started","scheduled"].includes(status)&&Number.isFinite(scheduledAt)&&scheduledAt>now+5*60_000;
}
export function hasCompleteBettableMarketSet(event,now=Date.now()){
 if(!event||event.startTimeConfirmed!==true||event.betstopActive===true||event.replacedBy)return false;
 const status=String(event.status||"").toLowerCase(),scheduledAt=Date.parse(String(event.scheduled||""));
 if(!["not_started","scheduled"].includes(status)||!Number.isFinite(scheduledAt)||scheduledAt<=now+5*60_000)return false;
 return REQUIRED_MARKETS.every(req=>(event.markets||[]).some(m=>
  m.marketCode===req.marketCode&&m.periodCode===req.periodCode&&isCompleteActiveMarket(m,now)));
}
export function filterPublicFt1x2Events(events,{now=Date.now()}={}){
 const eligible=(events||[]).filter(e=>isPrematchDisplayEligible(e,now));
 const complete=eligible.filter(e=>hasCompleteBettableMarketSet(e,now));
 const display=eligible.map(e=>({...e,markets:filterCompleteBettableMarkets(e.markets,now)}));
 return {events:display,eligibleEvents:eligible.length,completeEvents:complete.length,
  incompleteEvents:eligible.length-complete.length,displayEvents:display.length};
}
export function applyFixtureScopedBettable(events,{globalReady=false,now=Date.now()}={}){
 return (events||[]).map(event=>{
  const ready=globalReady===true&&hasCompleteBettableMarketSet(event,now);
  return {...event,markets:filterCompleteBettableMarkets(event.markets,now).map(m=>({...m,
   books:(m.books||[]).map(b=>({...b,outcomes:(b.outcomes||[]).map(o=>({...o,bettable:ready&&o.bettable===true}))}))
  }))};
 });
}
export function filterCompleteBettableEvents(events,{now=Date.now()}={}){
 const eligible=(events||[]).filter(e=>isPrematchDisplayEligible(e,now));
 const complete=eligible.filter(e=>hasCompleteBettableMarketSet(e,now));
 return {events:complete.map(e=>({...e,markets:filterCompleteBettableMarkets(e.markets,now)})),
  eligibleEvents:eligible.length,incompleteEvents:eligible.length-complete.length};
}