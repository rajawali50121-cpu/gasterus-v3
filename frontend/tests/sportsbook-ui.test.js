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
const helpers=vm.runInNewContext(`${helperCode};({isValidOdds,expectedOutcomeCount,hasCompleteOutcomes,hasBettableCompleteOutcomes,selectPrimaryBook,groupEventsByCompetition,marketPeriod,compactOutcomeLabel})`);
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
const ft={id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",key:"ft-1x2",periodCode:"FT"};
const ht={id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",key:"ht-1x2",periodCode:"HT"};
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
  assert.match(source,/allEvents=\[\.\.\.eventMap\.values\(\)\]/);
});

test("internal price source order is preserved and ticket leg carries the internal source ID",()=>{
  const market={...ft,books:[
    book("GASTERUS-PRIMARY","internal-source-a",undefined),
    book("GASTERUS-SECONDARY","internal-source-b",undefined)
  ]};
  const selected=helpers.selectPrimaryBook(market);
  assert.equal(selected.id,"internal-source-a");
  const firstSource=helpers.selectPrimaryBook({...ft,books:[book("GASTERUS-SECONDARY","source-b"),book("GASTERUS-PRIMARY","source-a")]});
  assert.equal(firstSource.id,"source-b");
  const leg=makeLeg({id:"event-1",home:"A",away:"B"},ft,selected,{...outcomes("P")[0]});
  assert.equal(leg.priceSourceId,"internal-source-a");
});

test("bettable complete internal price source outranks a locked internal price sourcemaker; locked remains display-only",()=>{
  const locked=book("GASTERUS-A","locked");
  locked.outcomes.forEach(outcome=>{outcome.bettable=false;});
  const active=book("GASTERUS-B","active");
  const selected=helpers.selectPrimaryBook({...ft,books:[locked,active]});
  assert.equal(selected.id,"active");
  assert.equal(helpers.hasBettableCompleteOutcomes(locked,ft),false);
  assert.equal(helpers.hasCompleteOutcomes(locked,ft),true);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[locked]}).id,"locked");
});
test("incomplete 1X2 outcome sets are not selected ahead of a complete internal price source",()=>{
  const incomplete=book("GASTERUS-A","incomplete");
  incomplete.outcomes=incomplete.outcomes.filter(outcome=>outcome.type!=="away");
  const complete=book("GASTERUS-B","complete");
  assert.equal(helpers.hasCompleteOutcomes(incomplete,ft),false);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete,complete]}).id,"complete");
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete]}),null);
});
test("AH and Totals require a complete same-line pair",()=>{
  const ah={id:"SOCCER_ASIAN_HANDICAP_2WAY",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",books:[]};
  const ahSameLine=book("GASTERUS-A","ah-same");
  ahSameLine.outcomes=[
    {type:"home",line:-0.5,oddsDecimal:1.95,bettable:true},
    {type:"away",line:0.5,oddsDecimal:1.95,bettable:true}
  ];
  const ahDifferentLine=book("GASTERUS-B","ah-different");
  ahDifferentLine.outcomes=[
    {type:"home",line:-0.5,oddsDecimal:1.95,bettable:true},
    {type:"away",line:1.5,oddsDecimal:1.95,bettable:true}
  ];
  assert.equal(helpers.hasCompleteOutcomes(ahSameLine,ah),true);
  assert.equal(helpers.hasCompleteOutcomes(ahDifferentLine,ah),false);
  assert.equal(helpers.selectPrimaryBook({...ah,books:[ahDifferentLine,ahSameLine]}).id,"ah-same");
  const totals={id:"SOCCER_TOTALS_2WAY",marketCode:"SOCCER_TOTALS_2WAY",books:[]};
  const totalsDifferentLine=book("GASTERUS-A","totals-different");
  totalsDifferentLine.outcomes=[
    {type:"over",line:2.5,oddsDecimal:1.95,bettable:true},
    {type:"under",line:3.5,oddsDecimal:1.95,bettable:true}
  ];
  assert.equal(helpers.hasCompleteOutcomes(totalsDifferentLine,totals),false);
  assert.equal(helpers.selectPrimaryBook({...totals,books:[totalsDifferentLine]}),null);
});
test("invalid numeric odds are rejected and the next complete internal price source is selected",()=>{
  for(const invalid of [NaN,Infinity,null,"",1,0,-1,"2.25"])assert.equal(helpers.isValidOdds(invalid),false);
  assert.equal(helpers.isValidOdds(1.01),true);
  const invalidPreferred=book("GASTERUS-A","bad",[NaN,3.1,3.4]);
  const fallback=book("BET365","valid",[2.05,3.1,3.4]);
  const selected=helpers.selectPrimaryBook({...ft,books:[invalidPreferred,fallback]});
  assert.equal(selected.id,"valid");
  const firstValid=book("unknown sportsbook","first-valid");
  assert.equal(helpers.selectPrimaryBook({...ft,books:[firstValid]}).id,"first-valid");
  const incomplete=book("GASTERUS-A","incomplete",[2.05,3.1,NaN]);
  assert.equal(helpers.selectPrimaryBook({...ft,books:[incomplete]}),null);
  assert.match(source,/Harga belum lengkap/);
  assert.match(source,/marketFilterSelect\?\.value!=="bettable"\|\|marketHasBettableOutcome\(market\)/);
  assert.match(source,/group\.events\.forEach\(event=>list\.append\(renderEvent\(event\)\)\)/);
});

test("HT and FT makeLeg payloads retain UI keys plus internal pricing IDs",()=>{
  const event={id:"same-event",home:"Home",away:"Away"};
  const ftBook=book("GASTERUS-A","book-ft");
  const htBook=book("GASTERUS-B","book-ht");
  const ftLeg=makeLeg(event,ft,ftBook,ftBook.outcomes[0]);
  const htLeg=makeLeg(event,ht,htBook,htBook.outcomes[1]);
  assert.deepEqual(Object.keys(htLeg).slice(0,7),[
    "sportEventId","internalMarketKey","priceSourceId","internalSelectionKey",
    "internalMarketId","internalSelectionId","expectedOdds"
  ]);
  assert.equal(ftLeg.internalMarketKey,"ft-1x2");
  assert.equal(htLeg.internalMarketKey,"ht-1x2");
  assert.equal(htLeg.priceSourceId,"book-ht");
  legContext.selectedLegs.set(event.id,ftLeg);
  legContext.toggleSelection(event,ht,htBook,htBook.outcomes[1]);
  assert.equal(legContext.selectedLegs.size,1);
  assert.equal(legContext.selectedLegs.get(event.id).internalMarketKey,"ht-1x2");
  assert.equal(legContext.selectedLegs.get(event.id).priceSourceId,"book-ht");
  assert.match(source,/item\.addEventListener\("click",\(\)=>toggleSelection\(event,market,book,outcome\)\)/);
  assert.match(source,/selectedLegs\.set\(event\.id,makeLeg\(event,market,book,outcome\)\)/);
  assert.match(source,/const requestPayload=\{[\s\S]*?sportEventId,internalMarketId,internalSelectionId,expectedOdds/);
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

test("front cards hide price-source labels and operational metrics while drawer retains internal price source details",()=>{
  const render=extractBetween("function renderMarketPanel(event,market,{allBooks=false,compact=false}={})","function marketHasBettableOutcome(market)");
  assert.match(render,/if\(!compact\)block\.append\(el\("div","book-label"/);
  assert.match(source,/renderMarketPanel\(event,market,\{allBooks:true\}\)/);
  const card=extractBetween("function renderEvent(event)","function openEventDetails(event,availableMarkets=null)");
  assert.doesNotMatch(card,/event-bottom/);
  assert.doesNotMatch(card,/outcome terverifikasi/i);
  assert.match(card,/event-more/);
});

test("Asian grid uses compact 1X2, handicap and totals labels with explicit FT/HT selection",()=>{
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY"},{type:"home"}),"1");
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY"},{type:"draw"}),"X");
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY"},{type:"away"}),"2");
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_TOTALS_2WAY",marketCode:"SOCCER_TOTALS_2WAY"},{type:"over"}),"O");
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_TOTALS_2WAY",marketCode:"SOCCER_TOTALS_2WAY"},{type:"under"}),"U");
  assert.equal(helpers.compactOutcomeLabel({id:"SOCCER_ASIAN_HANDICAP_2WAY",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY"},{type:"home"}),"H");
  assert.equal(helpers.marketPeriod({marketCode:"SOCCER_1X2_3WAY",periodCode:"HT"}),"HT");
  assert.equal(helpers.marketPeriod({id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",periodCode:"FT"}),"FT");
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
    {id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",periodCode:"FT"},
    {id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",periodCode:"HT",}
  ]};
  const htOnly={id:"sr:sport_event:999",competition:"Indonesia · National Cup",competitionId:"sr:tournament:8",markets:[
    {id:"SOCCER_1X2_3WAY",marketCode:"SOCCER_1X2_3WAY",periodCode:"HT",}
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
 const card=extractBetween("function renderEvent(event)","function openEventDetails(event,availableMarkets=null)");
 assert.ok(card.includes("if(extras.length)"));
 assert.ok(card.includes('extras.length+" +"'));
 const responsive=readFileSync(new URL("../css/pages/sportsbook-reference.css",import.meta.url),"utf8");
 assert.ok(responsive.includes(".betslip.is-collapsed{display:none!important}"));
 assert.ok(responsive.includes(".betslip.is-expanded{position:fixed"));
});



test("HT-only events are excluded from all-period main tabs and included by HT filter",()=>{
  const periodCode=extractBetween("function hasPeriodBlock(event,period)","function outcomeSide(outcome,kind)");
  const filterCode=extractBetween("function eventsMatchingPeriod(events,period,tab=","function updateTabCounts()");
  const context={...helpers,marketKind:market=>market.marketCode==="SOCCER_1X2_3WAY"?"1x2":null,
    primaryMarketBook:market=>helpers.selectPrimaryBook(market),lineGroups:()=>[],
    outcomeSide:outcome=>["home","draw","away"].includes(outcome.type)?outcome.type:null};
  const fns=vm.runInNewContext(periodCode+";"+filterCode+";({hasPeriodBlock,hasFullTimeBlock,eventsMatchingPeriod})",context);
  const completeBook=book("GASTERUS-A","complete");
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
  const dnbOnly={markets:[{id:"UNSUPPORTED",marketCode:"UNSUPPORTED",books:[book("GASTERUS-A","dnb")]}]};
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

test("odds change tracker uses the complete four-part identity and ignores initial baseline",()=>{
  const trackerCode=extractBetween("function oddsChangeKey","const oddsSnapshotTracker");
  const trackerFns=vm.runInNewContext(trackerCode+";({oddsChangeKey,createOddsSnapshotTracker})",{isValidOdds:value=>typeof value==="number"&&Number.isFinite(value)&&value>1});
  const tracker=trackerFns.createOddsSnapshotTracker();
  const event={id:"event-1"},market={key:"market-ft"},bookmaker={id:"book-a"};
  const outcome={selectionKey:"selection-home",oddsDecimal:2.1};
  assert.equal(trackerFns.oddsChangeKey(event,market,bookmaker,outcome),"event-1:market-ft:book-a:selection-home");
  tracker.accept([{...event,markets:[{...market,books:[{...bookmaker,outcomes:[outcome]}]}]}],1000);
  assert.equal(tracker.get(event,market,bookmaker,outcome,1000),null);
  tracker.accept([{...event,markets:[{...market,books:[{...bookmaker,outcomes:[{...outcome,oddsDecimal:2.4}]}]}]}],2000);
  assert.equal(tracker.get(event,market,bookmaker,outcome,2000).direction,"up");
  assert.equal(tracker.get(event,market,bookmaker,outcome,2000).previousPrice,2.1);
  assert.equal(tracker.get(event,market,bookmaker,outcome,2000).currentPrice,2.4);
  assert.equal(tracker.get({id:"event-2"},market,bookmaker,outcome,2000),null);
  assert.equal(tracker.get(event,{key:"market-ht"},bookmaker,outcome,2000),null);
  assert.equal(tracker.get(event,market,{id:"book-b"},outcome,2000),null);
  tracker.accept([{...event,markets:[{...market,books:[{...bookmaker,outcomes:[{...outcome,oddsDecimal:1.9}]}]}]}],2500);
  assert.equal(tracker.get(event,market,bookmaker,outcome,2500).direction,"down");
  assert.equal(tracker.get(event,market,bookmaker,outcome,2500).previousPrice,2.4);
  assert.equal(tracker.get(event,market,bookmaker,outcome,2500).currentPrice,1.9);
  assert.equal(tracker.get(event,market,bookmaker,outcome,14500),null);
});
test("odds movement does not mutate the selected Bet Slip expectedOdds",()=>{
  const trackerCode=extractBetween("function oddsChangeKey","const oddsSnapshotTracker");
  const tracker=vm.runInNewContext(trackerCode+";createOddsSnapshotTracker",{isValidOdds:value=>typeof value==="number"&&Number.isFinite(value)&&value>1})();
  const event={id:"event-immutable",home:"Home",away:"Away"},market={...ft,key:"market-ft"};
  const selectedBook=book("GASTERUS-A","book-a"),selectedOutcome=selectedBook.outcomes[0];
  const leg=makeLeg(event,market,selectedBook,selectedOutcome);
  legContext.selectedLegs.set(event.id,leg);
  const expectedBefore=legContext.selectedLegs.get(event.id).expectedOdds;
  tracker.accept([{...event,markets:[{...market,books:[{...selectedBook,outcomes:[{...selectedOutcome,oddsDecimal:2.9}]}]}]}],1000);
  tracker.accept([{...event,markets:[{...market,books:[{...selectedBook,outcomes:[{...selectedOutcome,oddsDecimal:3.2}]}]}]}],2000);
  assert.equal(tracker.get(event,market,selectedBook,selectedOutcome,2000).direction,"up");
  assert.equal(legContext.selectedLegs.get(event.id).expectedOdds,expectedBefore);
  assert.equal(expectedBefore,String(selectedOutcome.oddsDecimal));
  legContext.selectedLegs.clear();
});
test("background refresh is single-flight, visible-only, timed out and retains the last valid snapshot on failure",()=>{
  assert.match(source,/let snapshotRefreshPromise=null/);
  assert.match(source,/new AbortController\(\)/);
  assert.match(source,/setTimeout\(\(\)=>controller\.abort\(\),12000\)/);
  assert.match(source,/function backgroundPoll\(\)[\s\S]*?document\.visibilityState!==\"visible\"/);
  assert.match(source,/setInterval\([\s\S]*?document\.visibilityState===\"visible\"[\s\S]*?\},15000\)/);
  assert.match(source,/if\(snapshotRefreshPromise\)return snapshotRefreshPromise/);
  const refresh=extractBetween("async function refreshSnapshot({background=false}={})","function load(){");
  assert.doesNotMatch(refresh,/allEvents=\[\]/);
  assert.match(refresh,/preserveSnapshotAfterFailure\(background,allEvents\.length>0\)/);
  const preserveCode=extractBetween("function preserveSnapshotAfterFailure","async function refreshSnapshot");
  const preserve=vm.runInNewContext(preserveCode+";preserveSnapshotAfterFailure");
  assert.equal(preserve(true,false),true);
  assert.equal(preserve(false,true),true);
  assert.equal(preserve(false,false),false);
  const matrixSelection=extractBetween("function makeMatrixSelection(event,market,book,outcome,kind,marker)","function renderMatrixColumn(");
  assert.match(source,/function renderMatrixColumn\([\s\S]*?makeMatrixSelection\(event,market,book,outcome,kind/);
  assert.match(matrixSelection,/oddsChangeIndicator\(event,market,book,outcome\)/);
  const panel=extractBetween("function renderMarketPanel(event,market,{allBooks=false,compact=false}={})","function marketHasBettableOutcome(market)");
  assert.match(panel,/oddsChangeIndicator\(event,market,book,outcome\)/);
  assert.match(source,/refreshButton\.addEventListener\(\"click\",load\)/);
});

test("front card renders every line from separate GASTERUS market rows",()=>{
  const lineCode=extractBetween("function lineGroups(markets,kind,period)","function handicapFavoredSide(market)");
  const context={
    primaryMarketBook:market=>market.books?.[0]||null,
    isValidOdds:value=>Number.isFinite(Number(value))&&Number(value)>1,
    outcomeSide:(outcome,kind)=>kind==="ou"
      ?(["over","under"].includes(outcome.type)?outcome.type:null)
      :(["home","away"].includes(outcome.type)?outcome.type:null)
  };
  const lineGroupsFn=vm.runInNewContext(lineCode+";lineGroups",context);
  const markets=[0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3,3.25,3.5,3.75,4].map((line,index)=>({
    key:"market-"+index,
    books:[{id:"GASTERUS",outcomes:[
      {type:"over",line,oddsDecimal:1.9,bettable:true,selectionKey:"over-"+index},
      {type:"under",line,oddsDecimal:1.9,bettable:true,selectionKey:"under-"+index}
    ]}]
  }));
  const groups=lineGroupsFn(markets,"ou","FT");
  assert.equal(groups.length,16);
  assert.deepEqual(Array.from(groups,group=>group.value),markets.map(market=>market.books[0].outcomes[0].line));
  assert.equal(groups[15].market.key,"market-15");
  assert.equal(lineGroupsFn(markets[0],"ou","FT").length,1,"single-market callers remain supported");
  assert.match(source,/byKind=\{hdp:\[\],ou:\[\], "1x2":\[\]\}/);
  assert.match(source,/Object\.values\(byKind\)\.flat\(\)/);
  assert.doesNotMatch(lineCode,/slice\(0,2\)/);
});


test("sportsbook frontend reads live score/timeline snapshots and marks stale data", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../js/sportsbook-v2.js", import.meta.url), "utf8");
  assert.match(source, /fetchLiveSportsbookSnapshot/);
  assert.match(source, /SPORTSBOOK_API_BASE/);
  assert.match(source, /public\/sportsbook\/v2\/live/);
  assert.match(source, /event\.liveScore/);
  assert.match(source, /event\.timeline/);
  assert.match(source, /SKOR TERAKHIR/);
  assert.match(source, /DATA TERTUNDA/);
  assert.match(source, /markets:\[\]/);
  assert.match(source, /selectedLegs\.delete\(liveEvent\.id\)/);
  assert.match(source, /if\(tab==="live"\)return events/);
});

test("member sportsbook hides internal feed diagnostics and reuses the exact login logo",()=>{
  const html=readFileSync(new URL("../sportsbook.html",import.meta.url),"utf8");
  const login=readFileSync(new URL("../login.html",import.meta.url),"utf8");
  const css=readFileSync(new URL("../css/pages/sportsbook-reference.css",import.meta.url),"utf8");
  const loginLogoSrc="/assets/logo.webp?v=20260913-reg-rt";
  assert.ok(login.includes(`src="${loginLogoSrc}" alt="GASTERUS" class="brand-logo-img"`));
  assert.ok(html.includes(`<img class="brand-logo-img" src="${loginLogoSrc}" alt="GASTERUS">`));
  assert.ok(html.includes('<section class="hero member-internal-diagnostics" hidden>'));
  assert.ok(html.includes('<section class="stats member-internal-diagnostics" aria-label="Ringkasan feed" hidden>'));
  assert.ok(html.includes('<section class="notice member-internal-diagnostics" id="notice" role="status" aria-live="polite" hidden>'));
  assert.ok(html.includes('id="feed-status"'));
  assert.ok(html.includes('id="event-count"'));
  assert.ok(html.includes('id="notice"'));
  assert.ok(css.includes(".member-internal-diagnostics[hidden]{display:none!important}"));
});
test("odds movement indicators use a green up arrow and red down arrow presentation",()=>{
  const css=readFileSync(new URL("../css/pages/sportsbook-reference.css",import.meta.url),"utf8");
  assert.ok(source.includes('direction==="up"?"▲":"▼"'));
  assert.ok(source.includes('change.previousPrice.toFixed(2)'));
  assert.ok(source.includes('indicator.title='));
  assert.ok(source.includes('expiresAt:now+12000'));
  assert.ok(css.includes(".odds-change-indicator.is-up{color:#087b52;background:#e5f7ed}"));
  assert.ok(css.includes(".odds-change-indicator.is-down{color:#c92e3b;background:#fff0f1}"));
  assert.ok(css.includes("@media(prefers-reduced-motion:reduce)"));
});


test("extra market details follow the visible card filters and omit empty categories",()=>{
  const detailCode=extractBetween("function detailTabsForMarkets(markets)","function renderEvent(event)");
  const detailTabs=vm.runInNewContext(detailCode+";detailTabsForMarkets",{
    marketKind:market=>market.kind||null,
    marketPeriod:market=>market.period||"FT"
  });
  const tabs=detailTabs([
    {kind:"hdp",period:"FT"},
    {kind:"ou",period:"FT"}
  ]);
  assert.deepEqual(Array.from(tabs,tab=>Array.from(tab)),[
    ["all","Semua"],
    ["handicap","HDP & O/U"]
  ]);
  assert.deepEqual(Array.from(detailTabs([{kind:"1x2",period:"HT"}]),tab=>Array.from(tab)),[
    ["all","Semua"],
    ["1x2","1X2"],
    ["ht","Babak 1"]
  ]);
  const card=extractBetween("function renderEvent(event)","function openEventDetails(event,availableMarkets=null)");
  assert.match(card,/const extras=markets\.filter\(market=>!displayed\.has\(market\)\)/);
  assert.match(card,/openEventDetails\(event,extras\)/);
  assert.match(source,/const tabs=detailTabsForMarkets\(markets\)/);
});
