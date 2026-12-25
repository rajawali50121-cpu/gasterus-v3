import test from "node:test";
import assert from "node:assert/strict";
import { filterCompleteBettableEvents, filterPublicFt1x2Events, hasCompleteBettableMarketSet } from "../src/sportsbook-next/market-coverage.js";
import { combineInternalSportsbookReadiness } from "../src/sportsbook-next/internal-market-service.js";

const now=Date.parse("2026-12-21T00:00:00.000Z");
const requirements=[
  ["FT","SOCCER_1X2_3WAY",null,["home","draw","away"]],
  ["FT","SOCCER_ASIAN_HANDICAP_2WAY","-0.25",["home_handicap","away_handicap"]],
  ["FT","SOCCER_TOTALS_2WAY","2.5",["over","under"]]
];

function makeEvent(){
  return {
    id:"sr:sport_event:12345",
    status:"scheduled",
    scheduled:new Date(now+60*60_000).toISOString(),
    startTimeConfirmed:true,
    betstopActive:false,
    replacedBy:null,
    markets:requirements.map(([periodCode,marketCode,lineValue,types],index)=>({
      marketCode,periodCode,lineValue,isActive:true,
      oddsExpiresAt:new Date(now+10*60_000).toISOString(),
      books:[{id:"GASTERUS",outcomes:types.map((type,selectionIndex)=>({
        type,bettable:true,oddsDecimal:2.05+selectionIndex/10,version:index+1
      }))}]
    }))
  };
}

test("FT 1X2/AH/O-U is eligible without HT 1X2",()=>{
  const event=makeEvent();
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
  const result=filterCompleteBettableEvents([event],{now});
  assert.equal(result.events.length,1);
  assert.equal(result.eligibleEvents,1);
  assert.equal(result.incompleteEvents,0);
});

test("HT 1X2 remains optional and does not block FT publication",()=>{
  const event=makeEvent();
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
  event.markets.push({
    marketCode:"SOCCER_1X2_3WAY",periodCode:"HT",lineValue:null,isActive:false,
    oddsExpiresAt:new Date(now+10*60_000).toISOString(),
    books:[{id:"GASTERUS",outcomes:[
      {type:"home",bettable:false,oddsDecimal:2.0},
      {type:"draw",bettable:false,oddsDecimal:3.0},
      {type:"away",bettable:false,oddsDecimal:4.0}
    ]}]
  });
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
});

test("an expired market hides the entire event from the member feed",()=>{
  const event=makeEvent();
  event.markets[2].oddsExpiresAt=new Date(now-1).toISOString();
  const result=filterCompleteBettableEvents([event],{now});
  assert.equal(result.events.length,0);
  assert.equal(result.eligibleEvents,1);
  assert.equal(result.incompleteEvents,1);
});

test("a missing or non-bettable outcome hides the event",()=>{
  const event=makeEvent();
  event.markets[1].books[0].outcomes[1].bettable=false;
  assert.equal(hasCompleteBettableMarketSet(event,now),false);
});

test("unconfirmed, replaced or betstopped events are excluded from coverage",()=>{
  const unconfirmed=makeEvent();unconfirmed.startTimeConfirmed=false;
  const replaced=makeEvent();replaced.replacedBy="sr:sport_event:99999";
  const betstopped=makeEvent();betstopped.betstopActive=true;
  const result=filterCompleteBettableEvents([unconfirmed,replaced,betstopped],{now});
  assert.equal(result.events.length,0);
  assert.equal(result.eligibleEvents,0);
  assert.equal(result.incompleteEvents,0);
});


test("a fresh alternate line is accepted after an older line expires",()=>{
  const event=makeEvent();
  event.markets.unshift({
    ...event.markets[1],
    lineValue:"-0.5",
    oddsExpiresAt:new Date(now-1).toISOString(),
    books:[{id:"GASTERUS",outcomes:[
      {type:"home_handicap",bettable:false,oddsDecimal:2},
      {type:"away_handicap",bettable:false,oddsDecimal:2}
    ]}]
  });
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
});


test("legacy active HT handicap and totals are not required for complete market coverage",()=>{
  const event=makeEvent();
  event.markets.push(
    {
      marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"HT",lineValue:"0.25",isActive:true,
      oddsExpiresAt:new Date(now+10*60_000).toISOString(),
      books:[{id:"GASTERUS",outcomes:[
        {type:"home_handicap",bettable:true,oddsDecimal:2.0},
        {type:"away_handicap",bettable:true,oddsDecimal:2.0}
      ]}]
    },
    {
      marketCode:"SOCCER_TOTALS_2WAY",periodCode:"HT",lineValue:"1.0",isActive:true,
      oddsExpiresAt:new Date(now+10*60_000).toISOString(),
      books:[{id:"GASTERUS",outcomes:[
        {type:"over",bettable:true,oddsDecimal:2.0},
        {type:"under",bettable:true,oddsDecimal:2.0}
      ]}]
    }
  );
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
});

test("public feed can display a complete FT 1X2 while keeping full bet coverage fail-closed",()=>{
  const event=makeEvent();
  event.markets=event.markets.filter(market=>market.marketCode==="SOCCER_1X2_3WAY"&&market.periodCode==="FT");
  const display=filterPublicFt1x2Events([event],{now});
  assert.equal(display.events.length,1);
  assert.deepEqual(display.events[0].markets.map(market=>market.marketCode),["SOCCER_1X2_3WAY"]);
  assert.equal(display.eligibleEvents,1);
  assert.equal(display.displayEvents,1);
  assert.equal(display.completeEvents,0);
  assert.equal(display.incompleteEvents,1);
  assert.equal(hasCompleteBettableMarketSet(display.events[0],now),false);
  const readiness=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{
    events:display.events,
    counts:{eligibleEvents:display.eligibleEvents,completeEvents:display.completeEvents,incompleteEvents:display.incompleteEvents}
  },{now});
  assert.equal(readiness.enabled,false);
  assert.equal(readiness.hasFreshBettableSelection,false);
  assert.equal(readiness.marketCoverage.completeEvents,0);
});

test("public FT 1X2 display still excludes expired, unconfirmed, replaced and betstopped fixtures",()=>{
  const expired=makeEvent();expired.markets=expired.markets.filter(m=>m.marketCode==="SOCCER_1X2_3WAY");expired.markets[0].oddsExpiresAt=new Date(now-1).toISOString();
  const unconfirmed=makeEvent();unconfirmed.startTimeConfirmed=false;
  const replaced=makeEvent();replaced.replacedBy="sr:sport_event:99999";
  const stopped=makeEvent();stopped.betstopActive=true;
  const result=filterPublicFt1x2Events([expired,unconfirmed,replaced,stopped],{now});
  assert.equal(result.events.length,0);
  assert.equal(result.displayEvents,0);
});
