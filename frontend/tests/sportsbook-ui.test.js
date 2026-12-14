import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source=readFileSync(new URL("../js/sportsbook-v2.js",import.meta.url),"utf8");
function extractBetween(startMarker,endMarker){
  const start=source.indexOf(startMarker);
  const end=source.indexOf(endMarker,start);
  assert.notEqual(start,-1,`missing ${startMarker}`);
  assert.notEqual(end,-1,`missing ${endMarker}`);
  return source.slice(start,end);
}
const helperCode=extractBetween("function isValidOdds(value)","function validOutcomeCount(event)");
const helpers=vm.runInNewContext(`${helperCode};({isValidOdds,normalizeBookmakerName,expectedOutcomeCount,hasCompleteOutcomes,selectPrimaryBook,groupEventsByCompetition})`);
const legCode=extractBetween("function makeLeg(event,market,book,outcome)","function renderEvent(event)");
const toggleCode=extractBetween("function toggleSelection(event,market,book,outcome)","function syncSelectionButtons()");
const legContext={
  linePresentation:()=>null,
  marketDisplayName:()=> "1X2",
  outcomeDisplayName:(outcome)=>outcome.type,
  selectedLegs:new Map(),
  renderBetslip:()=>{},
  syncSelectionButtons:()=>{},
  betslip:{scrollIntoView:()=>{}},
  betslipStatus:{textContent:""}
};
vm.runInNewContext(`${legCode};${toggleCode};globalThis.makeLeg=makeLeg;globalThis.toggleSelection=toggleSelection;`,legContext);
const makeLeg=legContext.makeLeg;
const ft={id:"sr:market:1",key:"ft-1x2"};
const ht={id:"102",key:"ht-1x2",providerProduct:"oddscomparison-regular-v1",periodCode:"HT"};
const outcomes=(prefix,prices=[2.1,3.2,3.5])=>["home","draw","away"].map((type,index)=>({
  type,selectionKey:`${prefix}-${type}`,oddsDecimal:prices[index],bettable:true
}));
const book=(name,id,prices)=>({name,id,outcomes:outcomes(id,prices)});

test("combined FT+HT and standalone HT events remain in competition groups",()=>{
  const combined={id:"event-combined",competition:"Premier League",markets:[ft,ht]};
  const standalone={id:"event-ht-only",competition:"Premier League",markets:[ht]};
  const groups=helpers.groupEventsByCompetition([combined,standalone]);
  assert.equal(groups.length,1);
  assert.deepEqual(Array.from(groups[0].events,event=>event.id),["event-combined","event-ht-only"]);
  assert.equal(groups[0].events[0].markets.length,2);
  assert.equal(groups[0].events[1].markets.length,1);
  assert.match(source,/allEvents=Array\.isArray\(snapshot\.events\)\?snapshot\.events:\[\]/);
});

test("bookmaker name matching is normalized but providerBookId remains unchanged",()=>{
  const market={...ft,books:[
    book("bwin","provider-id-W",undefined),
    book("BET365","provider-id-B",undefined),
    book("bet365","provider-id-b",undefined)
  ]};
  const selected=helpers.selectPrimaryBook(market);
  assert.equal(helpers.normalizeBookmakerName(" BET365 "),"bet365");
  assert.equal(selected.id,"provider-id-B");
  const pinnacleFirst=helpers.selectPrimaryBook({...ft,books:[book("BET365","bet365-id"),book("pinnacle","pinnacle-id")]});
  assert.equal(pinnacleFirst.id,"pinnacle-id");
  const leg=makeLeg({id:"event-1",home:"A",away:"B"},ft,selected,{...outcomes("P")[0]});
  assert.equal(leg.providerBookId,"provider-id-B");
});

test("invalid numeric odds are rejected and the next complete priority book is selected",()=>{
  for(const invalid of [NaN,Infinity,null,"",1,0,-1,"2.25"])assert.equal(helpers.isValidOdds(invalid),false);
  assert.equal(helpers.isValidOdds(1.01),true);
  const invalidPreferred=book("pinnacle","bad",[NaN,3.1,3.4]);
  const fallback=book("BET365","valid",[2.05,3.1,3.4]);
  const selected=helpers.selectPrimaryBook({...ft,books:[invalidPreferred,fallback]});
  assert.equal(selected.id,"valid");
  const firstValid=book("unknown sportsbook","first-valid");
  assert.equal(helpers.selectPrimaryBook({...ft,books:[firstValid]}).id,"first-valid");
  const incomplete=book("pinnacle","incomplete",[2.05,3.1,NaN]);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete]}),null);
  assert.match(source,/Harga belum lengkap/);
  assert.match(source,/marketFilterSelect\?\.value!=="verified"\|\|expectedOutcomeCount\(market\)>0\|\|marketHasVerifiedOutcome\(market\)/);
  assert.match(source,/group\.events\.forEach\(event=>list\.append\(renderEvent\(event\)\)\)/);
});

test("HT and FT makeLeg payloads retain provider identifiers and one event replaces its prior selection",()=>{
  const event={id:"same-event",home:"Home",away:"Away"};
  const ftBook=book("pinnacle","book-ft");
  const htBook=book("bet365","book-ht");
  const ftLeg=makeLeg(event,ft,ftBook,ftBook.outcomes[0]);
  const htLeg=makeLeg(event,ht,htBook,htBook.outcomes[1]);
  assert.deepEqual(Object.keys(htLeg).slice(0,5),[
    "providerEventId","providerMarketKey","providerBookId","providerSelectionKey","expectedOdds"
  ]);
  assert.equal(ftLeg.providerMarketKey,"ft-1x2");
  assert.equal(htLeg.providerMarketKey,"ht-1x2");
  assert.equal(htLeg.providerBookId,"book-ht");
  legContext.selectedLegs.set(event.id,ftLeg);
  legContext.toggleSelection(event,ht,htBook,htBook.outcomes[1]);
  assert.equal(legContext.selectedLegs.size,1);
  assert.equal(legContext.selectedLegs.get(event.id).providerMarketKey,"ht-1x2");
  assert.equal(legContext.selectedLegs.get(event.id).providerBookId,"book-ht");
  assert.match(source,/item\.addEventListener\("click",\(\)=>toggleSelection\(event,market,book,outcome\)\)/);
  assert.match(source,/selectedLegs\.set\(event\.id,makeLeg\(event,market,book,outcome\)\)/);
  assert.match(source,/const requestPayload=\{[\s\S]*?providerEventId,providerMarketKey,providerBookId,providerSelectionKey,expectedOdds/);
});
