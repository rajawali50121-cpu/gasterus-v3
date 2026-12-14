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
const helpers=vm.runInNewContext(`${helperCode};({isValidOdds,normalizeBookmakerName,expectedOutcomeCount,hasCompleteOutcomes,hasBettableCompleteOutcomes,selectPrimaryBook,groupEventsByCompetition,marketPeriod,compactOutcomeLabel})`);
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

test("bettable complete bookmaker outranks a locked priority bookmaker; locked remains display-only",()=>{
  const locked=book("pinnacle","locked");
  locked.outcomes.forEach(outcome=>{outcome.bettable=false;});
  const active=book("bet365","active");
  const selected=helpers.selectPrimaryBook({...ft,books:[locked,active]});
  assert.equal(selected.id,"active");
  assert.equal(helpers.hasBettableCompleteOutcomes(locked,ft),false);
  assert.equal(helpers.hasCompleteOutcomes(locked,ft),true);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[locked]}).id,"locked");
});
test("incomplete 1X2 outcome sets are not selected ahead of a complete bookmaker",()=>{
  const incomplete=book("pinnacle","incomplete");
  incomplete.outcomes=incomplete.outcomes.filter(outcome=>outcome.type!=="away");
  const complete=book("bet365","complete");
  assert.equal(helpers.hasCompleteOutcomes(incomplete,ft),false);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete,complete]}).id,"complete");
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete]}),null);
});
test("AH and Totals require a complete same-line pair",()=>{
  const ah={id:"sr:market:16",books:[]};
  const ahSameLine=book("pinnacle","ah-same");
  ahSameLine.outcomes=[
    {type:"home",line:-0.5,oddsDecimal:1.95,bettable:true},
    {type:"away",line:0.5,oddsDecimal:1.95,bettable:true}
  ];
  const ahDifferentLine=book("bet365","ah-different");
  ahDifferentLine.outcomes=[
    {type:"home",line:-0.5,oddsDecimal:1.95,bettable:true},
    {type:"away",line:1.5,oddsDecimal:1.95,bettable:true}
  ];
  assert.equal(helpers.hasCompleteOutcomes(ahSameLine,ah),true);
  assert.equal(helpers.hasCompleteOutcomes(ahDifferentLine,ah),false);
  assert.equal(helpers.selectPrimaryBook({...ah,books:[ahDifferentLine,ahSameLine]}).id,"ah-same");
  const totals={id:"sr:market:18",books:[]};
  const totalsDifferentLine=book("pinnacle","totals-different");
  totalsDifferentLine.outcomes=[
    {type:"over",line:2.5,oddsDecimal:1.95,bettable:true},
    {type:"under",line:3.5,oddsDecimal:1.95,bettable:true}
  ];
  assert.equal(helpers.hasCompleteOutcomes(totalsDifferentLine,totals),false);
  assert.equal(helpers.selectPrimaryBook({...totals,books:[totalsDifferentLine]}),null);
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

test("competition grouping is unique and uses a neutral fallback instead of a fake soccer league",()=>{
  const events=[
    {id:"one",competition:"England · Premier League",competitionId:"sr:competition:17"},
    {id:"two",competition:"England · Premier League",competitionId:"sr:competition:17"},
    {id:"three",competition:null}
  ];
  const groups=helpers.groupEventsByCompetition(events);
  assert.equal(groups.length,2);
  assert.equal(groups.find(group=>group.competition==="England · Premier League").events.length,2);
  assert.equal(groups.find(group=>group.competition==="Kompetisi belum tersedia").events.length,1);
  assert.doesNotMatch(source,/event\?\.competition\s*\|\|\s*"SEPAK BOLA"/);
});

test("front cards hide bookmaker labels and operational metrics while drawer retains bookmaker comparison",()=>{
  const render=extractBetween("function renderMarketPanel(event,market,{allBooks=false,compact=false}={})","function marketHasVerifiedOutcome(market)");
  assert.match(render,/if\(!compact\)block\.append\(el\("div","book-label"/);
  assert.match(source,/renderMarketPanel\(event,market,\{allBooks:true\}\)/);
  const card=extractBetween("function renderEvent(event)","function openEventDetails(event)");
  assert.doesNotMatch(card,/event-bottom/);
  assert.doesNotMatch(card,/outcome terverifikasi/i);
  assert.match(card,/event-more/);
});

test("Asian grid uses compact 1X2, handicap and totals labels with explicit FT/HT selection",()=>{
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:1"},{type:"home"}),"1");
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:1"},{type:"draw"}),"X");
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:1"},{type:"away"}),"2");
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:18"},{type:"over"}),"O");
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:18"},{type:"under"}),"U");
  assert.equal(helpers.compactOutcomeLabel({id:"sr:market:16"},{type:"home"}),"H");
  assert.equal(helpers.marketPeriod({id:"102",providerProduct:"oddscomparison-regular-v1"}),"HT");
  assert.equal(helpers.marketPeriod({id:"sr:market:1",periodCode:"FT"}),"FT");
  assert.ok(source.includes('const columns=["hdp","ou","1x2"]'));
  assert.match(source,/periodFilterSelect\?\.addEventListener\("change",\(\)=>\{renderEventList\(\);updateTabCounts\(\);\}\)/);
});

test("390px layout prevents line wrapping and uses bounded two-zone grid tracks",()=>{
  const css=readFileSync(new URL("../css/pages/sportsbook-reference.css",import.meta.url),"utf8");
  assert.match(css,/grid-template-columns:minmax\(0,45fr\) minmax\(0,55fr\)/);
  assert.match(css,/grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(css,/white-space:nowrap/);
  assert.match(css,/@media\(max-width:420px\)/);
  assert.match(css,/word-break:keep-all/);
 assert.match(css,/\.sb-period-ht\.sb-period-single-1x2 \.sb-period-grid\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
 assert.match(css,/\.sb-period-ht\.sb-period-single-1x2 \.sb-market-column\{grid-column:3\}/);
});

test("FT+HT markets stay on one event card and an unmatched HT-only event remains renderable",()=>{
  const merged={id:"sr:sport_event:123",competition:"England · Premier League",competitionId:"sr:competition:17",markets:[
    {id:"sr:market:1",periodCode:"FT"},
    {id:"102",periodCode:"HT",providerProduct:"oddscomparison-regular-v1"}
  ]};
  const htOnly={id:"sr:sport_event:999",competition:"Indonesia · National Cup",competitionId:"sr:tournament:8",markets:[
    {id:"102",periodCode:"HT",providerProduct:"oddscomparison-regular-v1"}
  ]};
  const groups=helpers.groupEventsByCompetition([merged,htOnly]);
  assert.equal(groups.reduce((count,group)=>count+group.events.length,0),2);
  assert.equal(merged.markets.length,2);
  assert.equal(merged.markets.filter(market=>helpers.marketPeriod(market)==="HT").length,1);
  assert.equal(htOnly.markets.length,1);
  assert.equal(helpers.marketPeriod(htOnly.markets[0]),"HT");
  assert.match(source,/group\.events\.forEach\(event=>list\.append\(renderEvent\(event\)\)\)/);
});


test("SBOTOP odds formats preserve decimal ticket price and color negative Indo/Malay values",()=>{
 const code=extractBetween("function oddsPresentation(value)","function formatOdds(value)");
 const context={oddsFormat:"decimal"};
 const present=vm.runInNewContext(code+";oddsPresentation",context);
 assert.deepEqual({...present(1.5)},{text:"1.50",className:"is-positive"});
 assert.deepEqual({...present(2.12)},{text:"2.12",className:"is-positive"});
 context.oddsFormat="indo";
 const indo=vm.runInNewContext(code+";oddsPresentation",context);
 assert.deepEqual({...indo(1.5)},{text:"-2.00",className:"is-negative"});
 assert.deepEqual({...indo(2.12)},{text:"+1.12",className:"is-positive"});
 context.oddsFormat="malay";
 const malay=vm.runInNewContext(code+";oddsPresentation",context);
 assert.deepEqual({...malay(1.5)},{text:"-0.50",className:"is-negative"});
 assert.deepEqual({...malay(3)},{text:"0.50",className:"is-positive"});
 assert.ok(source.includes('let oddsFormat="decimal"'));
 const html=readFileSync(new URL("../sportsbook.html",import.meta.url),"utf8");
 assert.match(html,/<option value="decimal" selected>Desimal<\/option>/);
 assert.doesNotMatch(html,/<option value="indo" selected>/);
 assert.ok(source.includes("expectedOdds:String(outcome.oddsDecimal)"));
});
test("SBOTOP cards expose BP and B1 matrix columns with side labels outside odds buttons",()=>{
 assert.ok(source.includes("function renderPeriodBlock"));
 assert.ok(source.includes("Handicap "));
 assert.ok(source.includes("Atas/Bawah "));
 assert.ok(source.includes('["home","H"],["away","A"]'));
 assert.ok(source.includes('["over","O"],["under","U"]'));
 assert.ok(source.includes('["home","H"],["away","A"],["draw","D"]'));
 assert.ok(source.includes("sb-side-label"));
 assert.ok(source.includes("sb-line-value"));
 assert.ok(source.includes('favored==="home"?"is-giver"'));
 assert.ok(source.includes('["FT","HT"].forEach'));
});
test("zero extra markets hide the N+ footer and collapsed mobile bet slip",()=>{
 const card=extractBetween("function renderEvent(event)","function openEventDetails(event)");
 assert.ok(card.includes("if(extras.length)"));
 assert.ok(card.includes("${extras.length} +"));
 const responsive=readFileSync(new URL("../css/pages/sportsbook-reference.css",import.meta.url),"utf8");
 assert.ok(responsive.includes(".betslip.is-collapsed{display:none!important}"));
 assert.ok(responsive.includes(".betslip.is-expanded{position:fixed"));
});



test("HT-only events are excluded from all-period main tabs and included by HT filter",()=>{
  const periodCode=extractBetween("function hasPeriodBlock(event,period)","function outcomeSide(outcome,kind)");
  const filterCode=extractBetween("function eventsMatchingPeriod(events,period,tab=","function updateTabCounts()");
  const context={...helpers,marketKind:market=>market.id==="102"?"1x2":market.id==="sr:market:1"?"1x2":null,
    primaryMarketBook:market=>helpers.selectPrimaryBook(market),lineGroups:()=>[],
    outcomeSide:outcome=>["home","draw","away"].includes(outcome.type)?outcome.type:null};
  const fns=vm.runInNewContext(periodCode+";"+filterCode+";({hasPeriodBlock,hasFullTimeBlock,eventsMatchingPeriod})",context);
  const completeBook=book("pinnacle","complete");
  const htOnly={id:"ht-only",markets:[{...ht,books:[completeBook]}]};
  const ftAndHt={id:"ft-ht",markets:[{...ft,books:[completeBook]},{...ht,books:[completeBook]}]};
  assert.equal(fns.hasFullTimeBlock(htOnly),false);
  assert.equal(fns.hasPeriodBlock(htOnly,"HT"),true);
  assert.deepEqual(Array.from(fns.eventsMatchingPeriod([htOnly,ftAndHt],"all"),event=>event.id),["ft-ht"]);
  assert.deepEqual(Array.from(fns.eventsMatchingPeriod([htOnly,ftAndHt],"HT"),event=>event.id),["ht-only","ft-ht"]);
});
test("DNB-only market cannot satisfy hasFullTimeBlock",()=>{
  const periodCode=extractBetween("function marketKind(market)","function outcomeSide(outcome,kind)");
  const context={...helpers,primaryMarketBook:market=>helpers.selectPrimaryBook(market),lineGroups:()=>[],
    outcomeSide:outcome=>["home","draw","away"].includes(outcome.type)?outcome.type:null};
  const fns=vm.runInNewContext(periodCode+";({hasFullTimeBlock})",context);
  const dnbOnly={markets:[{id:"sr:market:11",books:[book("pinnacle","dnb")]}]};
  assert.equal(fns.hasFullTimeBlock(dnbOnly),false);
});
test("event ordering remains popular-league grouping followed by kickoff time",()=>{
  assert.match(source,/events\.sort\(\(a,b\)=>new Date\(a\.scheduled\|\|0\)-new Date\(b\.scheduled\|\|0\)\)/);
  assert.match(source,/return rank\(a\.competition\)-rank\(b\.competition\)\|\|a\.competition\.localeCompare/);
});
test("1X2-only matrix omits an empty market column",()=>{
  assert.match(source,/return outcomes\.length\?column:null/);
  assert.match(source,/const outcomes=order\.map\(\(\[side\]\)=>book\.outcomes\.find\([\s\S]*?\)\.filter\(Boolean\)/);
});
