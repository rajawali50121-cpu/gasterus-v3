import test from "node:test";
import assert from "node:assert/strict";
import {applyFixtureScopedBettable,filterCompleteBettableEvents,filterPublicFt1x2Events,hasCompleteBettableMarketSet} from "../src/sportsbook-next/market-coverage.js";
import {combineInternalSportsbookReadiness} from "../src/sportsbook-next/internal-market-service.js";
const now=Date.parse("2026-12-21T00:00:00.000Z");
const defs=[
 ["FT","SOCCER_1X2_3WAY",null,["home","draw","away"]],
 ["FT","SOCCER_ASIAN_HANDICAP_2WAY","-0.75",["home_handicap","away_handicap"]],
 ["FT","SOCCER_TOTALS_2WAY","2.5",["over","under"]]
];
const makeMarket=([periodCode,marketCode,lineValue,types],index=0)=>({
 marketCode,periodCode,lineValue,isActive:true,oddsExpiresAt:new Date(now+600000).toISOString(),
 books:[{id:"GASTERUS",outcomes:types.map((type,i)=>({type,bettable:true,oddsDecimal:2.05+i/10,version:index+1}))}]
});
function makeEvent(){return {id:"sr:sport_event:12345",status:"scheduled",scheduled:new Date(now+3600000).toISOString(),
 startTimeConfirmed:true,betstopActive:false,replacedBy:null,markets:defs.map(makeMarket)};}
test("FT 1X2 is minimum coverage; AH and O/U are independently optional",()=>{
 const e=makeEvent();e.markets=e.markets.filter(m=>m.marketCode==="SOCCER_1X2_3WAY");
 assert.equal(hasCompleteBettableMarketSet(e,now),true);
 const r=filterCompleteBettableEvents([e],{now});assert.equal(r.events.length,1);assert.equal(r.incompleteEvents,0);
});
test("optional AH/O-U are retained only when complete and valid",()=>{
 const e=makeEvent();e.markets[2].lineValue="5.5";
 assert.equal(filterCompleteBettableEvents([e],{now}).events[0].markets.length,3);
 e.markets[2].lineValue="20.25";const r=filterCompleteBettableEvents([e],{now});
 assert.equal(r.events[0].markets.length,2);assert.equal(hasCompleteBettableMarketSet(e,now),true);
});
test("incomplete optional AH is hidden without blocking valid 1X2",()=>{
 const e=makeEvent();e.markets[1].books[0].outcomes[1].bettable=false;
 const r=filterCompleteBettableEvents([e],{now});
 assert.equal(r.events.length,1);assert.deepEqual(r.events[0].markets.map(m=>m.marketCode),["SOCCER_1X2_3WAY","SOCCER_TOTALS_2WAY"]);
});
test("expired optional odds do not suspend fresh 1X2",()=>{
 const e=makeEvent();e.markets[1].oddsExpiresAt=new Date(now-1).toISOString();
 const r=filterCompleteBettableEvents([e],{now});
 assert.equal(r.events.length,1);assert.deepEqual(r.events[0].markets.map(m=>m.marketCode),["SOCCER_1X2_3WAY","SOCCER_TOTALS_2WAY"]);
});
test("HT markets remain optional and are not exposed as FT",()=>{
 const e=makeEvent();e.markets.push({...makeMarket(["HT","SOCCER_ASIAN_HANDICAP_2WAY","-0.75",["home_handicap","away_handicap"]]),periodCode:"HT"});
 assert.equal(hasCompleteBettableMarketSet(e,now),true);
 assert.ok(filterCompleteBettableEvents([e],{now}).events[0].markets.every(m=>m.periodCode==="FT"));
});
test("expired or incomplete required FT 1X2 hides fixture from bettable feed",()=>{
 const a=makeEvent();a.markets[0].oddsExpiresAt=new Date(now-1).toISOString();
 const b=makeEvent();b.markets[0].books[0].outcomes[2].bettable=false;
 const r=filterCompleteBettableEvents([a,b],{now});
 assert.equal(r.events.length,0);assert.equal(r.eligibleEvents,2);assert.equal(r.incompleteEvents,2);
});
test("unconfirmed, replaced or betstopped fixtures are excluded",()=>{
 const a=makeEvent();a.startTimeConfirmed=false;const b=makeEvent();b.replacedBy="sr:sport_event:99999";
 const c=makeEvent();c.betstopActive=true;const r=filterCompleteBettableEvents([a,b,c],{now});
 assert.equal(r.events.length,0);assert.equal(r.eligibleEvents,0);
});
test("public feed displays confirmed fixtures with independent market coverage",()=>{
 const e=makeEvent();e.markets=e.markets.filter(m=>m.marketCode==="SOCCER_1X2_3WAY");
 const d=filterPublicFt1x2Events([e],{now});assert.equal(d.events.length,1);assert.equal(d.completeEvents,1);
 const r=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{events:d.events,
  counts:{eligibleEvents:1,completeEvents:1,incompleteEvents:0}},{now});
 assert.equal(r.enabled,true);assert.equal(r.hasFreshBettableSelection,true);
});
test("fixture readiness isolates optional-market failures",()=>{
 const es=[makeEvent(),makeEvent(),makeEvent(),makeEvent()];es.forEach((e,i)=>e.id="sr:sport_event:"+(12345+i));
 es[1].markets=es[1].markets.filter(m=>m.marketCode!=="SOCCER_ASIAN_HANDICAP_2WAY");
 es[2].markets[0].books[0].outcomes[1].bettable=false;es[3].markets[2].books[0].outcomes[1].bettable=false;
 const d=filterPublicFt1x2Events(es,{now});assert.equal(d.completeEvents,3);assert.equal(d.incompleteEvents,1);
 const r=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{events:d.events,
  counts:{eligibleEvents:4,completeEvents:3,incompleteEvents:1}},{now});
 const scoped=applyFixtureScopedBettable(d.events,{globalReady:r.enabled,now});
 const bettable=scoped.map(e=>e.markets.some(m=>m.books.some(b=>b.outcomes.some(o=>o.bettable))));
 assert.deepEqual(bettable,[true,true,false,true]);
 assert.deepEqual(scoped[1].markets.map(m=>m.marketCode),["SOCCER_1X2_3WAY","SOCCER_TOTALS_2WAY"]);
 assert.deepEqual(scoped[3].markets.map(m=>m.marketCode),["SOCCER_1X2_3WAY","SOCCER_ASIAN_HANDICAP_2WAY"]);
});
test("global readiness remains closed without complete FT 1X2",()=>{
 const r=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{events:[],
  counts:{eligibleEvents:2,completeEvents:0,incompleteEvents:2}},{now});
 assert.equal(r.enabled,false);assert.ok(r.reasons.includes("NO_ACTIVE_INTERNAL_ODDS"));
});
test("fixture discovery retains confirmed fixtures without a market",()=>{
 const e=makeEvent();e.markets=[];const r=filterPublicFt1x2Events([e],{now});
 assert.equal(r.events.length,1);assert.equal(r.completeEvents,0);assert.deepEqual(r.events[0].markets,[]);
});