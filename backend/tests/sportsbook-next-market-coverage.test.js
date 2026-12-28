import test from "node:test";
import assert from "node:assert/strict";
import { applyFixtureScopedBettable, filterCompleteBettableEvents, filterPublicFt1x2Events, hasCompleteBettableMarketSet } from "../src/sportsbook-next/market-coverage.js";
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

test("complete O/U coverage accepts valid high-goal lines but rejects out-of-range totals",()=>{
  const event=makeEvent();
  event.markets[2].lineValue="5.5";
  assert.equal(hasCompleteBettableMarketSet(event,now),true);
  event.markets[2].lineValue="20.25";
  assert.equal(hasCompleteBettableMarketSet(event,now),false);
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

test("public fixture display retains an expired-odds fixture while excluding unconfirmed, replaced and betstopped fixtures",()=>{
  const expired=makeEvent();expired.markets[0].oddsExpiresAt=new Date(now-1).toISOString();
  const unconfirmed=makeEvent();unconfirmed.startTimeConfirmed=false;
  const replaced=makeEvent();replaced.replacedBy="sr:sport_event:99999";
  const stopped=makeEvent();stopped.betstopActive=true;
  const result=filterPublicFt1x2Events([expired,unconfirmed,replaced,stopped],{now});
  assert.equal(result.events.length,1);
  assert.equal(result.events[0].id,expired.id);
  assert.equal(result.displayEvents,1);
  assert.equal(result.eligibleEvents,1);
  assert.equal(result.completeEvents,0);
  assert.equal(result.incompleteEvents,1);
  assert.ok(Date.parse(result.events[0].markets[0].oddsExpiresAt)<=now);
  assert.equal(hasCompleteBettableMarketSet(result.events[0],now),false);
});

test("fixture-scoped readiness allows two complete fixtures while two incomplete fixtures remain non-bettable",()=>{
  const fixtures=[makeEvent(),makeEvent(),makeEvent(),makeEvent()];
  fixtures.forEach((event,index)=>{event.id="sr:sport_event:"+(12345+index);});
  fixtures[2].markets=fixtures[2].markets.filter(market=>market.marketCode!=="SOCCER_ASIAN_HANDICAP_2WAY");
  fixtures[3].markets[2].books[0].outcomes[1].bettable=false;

  const display=filterPublicFt1x2Events(fixtures,{now});
  assert.equal(display.events.length,4);
  assert.equal(display.eligibleEvents,4);
  assert.equal(display.completeEvents,2);
  assert.equal(display.incompleteEvents,2);

  const readiness=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{
    events:display.events,
    counts:{
      eligibleEvents:display.eligibleEvents,
      completeEvents:display.completeEvents,
      incompleteEvents:display.incompleteEvents
    }
  },{now});
  assert.equal(readiness.enabled,true);
  assert.equal(readiness.hasFreshBettableSelection,true);
  assert.deepEqual(readiness.marketCoverage,{eligibleEvents:4,completeEvents:2,incompleteEvents:2});

  const scoped=applyFixtureScopedBettable(display.events,{globalReady:readiness.enabled,now});
  const bettableByFixture=scoped.map(event=>event.markets.some(market=>
    market.books.some(book=>book.outcomes.some(outcome=>outcome.bettable===true))
  ));
  assert.deepEqual(bettableByFixture,[true,true,false,false]);
});

test("global odds availability remains closed when no fixture is complete or coverage counts are inconsistent",()=>{
  const none=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{
    events:[],counts:{eligibleEvents:2,completeEvents:0,incompleteEvents:2}
  },{now});
  assert.equal(none.enabled,false);
  assert.ok(none.reasons.includes("NO_ACTIVE_INTERNAL_ODDS"));
  const invalid=combineInternalSportsbookReadiness({enabled:true,reasons:[]},{
    events:[],counts:{eligibleEvents:2,completeEvents:3,incompleteEvents:0}
  },{now});
  assert.equal(invalid.enabled,false);
  assert.ok(invalid.reasons.includes("NO_ACTIVE_INTERNAL_ODDS"));
});


test("public feed retains confirmed fixtures when no internal market exists",()=>{
  const fixture=makeEvent();
  fixture.markets=[];
  const result=filterPublicFt1x2Events([fixture],{now});
  assert.equal(result.events.length,1);
  assert.equal(result.displayEvents,1);
  assert.equal(result.eligibleEvents,1);
  assert.equal(result.completeEvents,0);
  assert.equal(result.incompleteEvents,1);
  assert.deepEqual(result.events[0].markets,[]);
  assert.equal(hasCompleteBettableMarketSet(result.events[0],now),false);
});
