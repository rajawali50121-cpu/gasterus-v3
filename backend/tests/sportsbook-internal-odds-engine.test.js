import test from "node:test";
import assert from "node:assert/strict";
import {
  decimalOddsToMicros, priceMarket, balanceMarketLiability,
  createAutoBetstop, assertMarketAcceptingBets,
  deriveProviderBaseline, isPlayableTwoWayOddsPair,
  readSportsbookRiskGuardLimits, assertSportsbookRiskExposure
} from "../src/sportsbook-next/internal-odds-engine.js";

const oneXTwo = [
  { key: "HOME", fairProbability: 0.5 },
  { key: "DRAW", fairProbability: 0.25 },
  { key: "AWAY", fairProbability: 0.25 }
];

test("decimal odds parser uses exact six-decimal integer representation", () => {
  assert.equal(decimalOddsToMicros("2.125"), 2_125_000n);
  assert.throws(() => decimalOddsToMicros("1.00"), { code: "INTERNAL_ODDS_OUT_OF_RANGE" });
  assert.throws(() => decimalOddsToMicros("2.1234567"), { code: "INTERNAL_ODDS_FORMAT_INVALID" });
});

test("internal 1X2 prices apply a bounded proportional margin", () => {
  const prices = priceMarket({ marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500 });
  assert.deepEqual(prices.map(row => row.key), ["HOME", "DRAW", "AWAY"]);
  assert.ok(Number(prices[0].oddsDecimal) < 2);
  assert.equal(prices[1].oddsDecimal, prices[2].oddsDecimal);
});

test("Asian handicap and totals support two-outcome prices", () => {
  for (const marketType of ["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]) {
    const result = priceMarket({
      marketType, selections: [
        { key: "OVER_OR_HOME", fairProbability: 0.52 },
        { key: "UNDER_OR_AWAY", fairProbability: 0.48 }
      ], marginBps: 450
    });
    assert.equal(result.length, 2);
    assert.ok(result.every(row => Number(row.oddsDecimal) > 1));
  }
});

test("invalid probability sum, market shape and margin are rejected", () => {
  assert.throws(() => priceMarket({
    marketType: "SOCCER_1X2_3WAY",
    selections: [{ key: "H", fairProbability: 0.5 }, { key: "D", fairProbability: 0.3 }, { key: "A", fairProbability: 0.3 }],
    marginBps: 500
  }), { code: "INTERNAL_MARKET_PROBABILITIES_NOT_NORMALIZED" });
  assert.throws(() => priceMarket({ marketType: "OTHER", selections: oneXTwo, marginBps: 500 }), { code: "INTERNAL_MARKET_TYPE_UNSUPPORTED" });
  assert.throws(() => priceMarket({ marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 0 }), { code: "INTERNAL_MARGIN_OUT_OF_RANGE" });
});

test("liability balancing lowers odds on the most exposed selection", () => {
  const balanced = balanceMarketLiability({
    marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500,
    exposureBySelection: { HOME: 1_000_000, DRAW: 100_000, AWAY: 100_000 }
  });
  assert.ok(Number(balanced.find(row => row.key === "HOME").oddsDecimal) <
    Number(balanced.find(row => row.key === "DRAW").oddsDecimal));
  assert.ok(Math.abs(balanced.reduce((sum, row) => sum + row.adjustedProbability, 0) - 1) < 1e-9);
});

test("liability balancing requires complete nonnegative integer exposure", () => {
  assert.throws(() => balanceMarketLiability({
    marketType: "SOCCER_1X2_3WAY", selections: oneXTwo, marginBps: 500,
    exposureBySelection: { HOME: 10, DRAW: 5 }
  }), { code: "INTERNAL_EXPOSURE_INVALID" });
});

test("incident betstop is idempotency-key ready and validates event and incident", () => {
  const stop = createAutoBetstop({
    eventId: "sr:sport_event:123", incidentType: "RED_CARD",
    reason: "Red card detected", now: "2026-12-15T10:00:00.000Z"
  });
  assert.equal(stop.active, true);
  assert.equal(stop.incidentType, "RED_CARD");
  assert.throws(() => createAutoBetstop({
    eventId: "123", incidentType: "GOAL", reason: "goal"
  }), { code: "INTERNAL_BETSTOP_EVENT_INVALID" });
});

test("bet acceptance rejects suspended, live, betstopped and expired markets", () => {
  const base = {
    marketActive: true, eventStatus: "not_started", betstopActive: false,
    oddsStatus: "ACTIVE", now: Date.parse("2026-12-15T10:00:00Z"),
    oddsExpiresAt: "2026-12-15T10:01:00Z"
  };
  assert.equal(assertMarketAcceptingBets(base), true);
  assert.throws(() => assertMarketAcceptingBets({ ...base, betstopActive: true }), { code: "INTERNAL_BETSTOP_ACTIVE" });
  assert.throws(() => assertMarketAcceptingBets({ ...base, eventStatus: "live" }), { code: "INTERNAL_EVENT_NOT_PREMATCH" });
  assert.throws(() => assertMarketAcceptingBets({ ...base, oddsExpiresAt: "2026-12-15T09:59:00Z" }), { code: "INTERNAL_ODDS_EXPIRED" });
});


test("extreme favourites retain valid decimal prices with a feasibility-capped margin", () => {
  const prices=priceMarket({
    marketType:"SOCCER_TOTALS_2WAY",marginBps:500,
    selections:[
      {key:"OVER",fairProbability:0.97},
      {key:"UNDER",fairProbability:0.03}
    ]
  });
  assert.ok(prices.every(row=>Number(row.oddsDecimal)>=1.01));
  assert.ok(Number(prices[0].oddsDecimal)<=1.011);
  assert.ok(Number(prices[1].oddsDecimal)>25);
  assert.throws(()=>priceMarket({
    marketType:"SOCCER_TOTALS_2WAY",marginBps:500,
    selections:[
      {key:"OVER",fairProbability:0.995},
      {key:"UNDER",fairProbability:0.005}
    ]
  }),{code:"INTERNAL_ODDS_OUT_OF_RANGE"});
});

test("provider baseline de-vigs complete bookmaker pairs with strict FT/HT product isolation",()=>{
  const eventId="sr:sport_event:123";
  const rows=[
    {provider_event_id:eventId,provider_product:"oddscomparison-prematch-v2",period_code:"FT",
      market_code:"SOCCER_TOTALS_2WAY",outcomes:{OVER:"OVER",UNDER:"UNDER"},
      expected_specifiers:"total=2.5",actual_specifiers:"total=2.5",market_live:false,market_active:true,
      price_active:true,provider_book_id:"book-a",outcome_type:"OVER",odds_decimal:"1.90",
      line_value:"2.5",source_updated_at:"2026-12-15T10:00:00Z"},
    {provider_event_id:eventId,provider_product:"oddscomparison-prematch-v2",period_code:"FT",
      market_code:"SOCCER_TOTALS_2WAY",outcomes:{OVER:"OVER",UNDER:"UNDER"},
      expected_specifiers:"total=2.5",actual_specifiers:"total=2.5",market_live:false,market_active:true,
      price_active:true,provider_book_id:"book-a",outcome_type:"UNDER",odds_decimal:"1.95",
      line_value:"2.5",source_updated_at:"2026-12-15T10:00:00Z"}
  ];
  const opts={eventId,marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",lineValue:2.5,
    now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300};
  const baseline=deriveProviderBaseline(rows,opts);
  assert.equal(baseline.providerProduct,"oddscomparison-prematch-v2");
  assert.equal(baseline.booksUsed,1);
  assert.deepEqual(baseline.selections.map(row=>row.key),["OVER","UNDER"]);
  assert.ok(Math.abs(baseline.selections.reduce((sum,row)=>sum+row.fairProbability,0)-1)<1e-12);
  assert.equal(deriveProviderBaseline(rows.slice(0,1),opts),null);
  assert.equal(deriveProviderBaseline(rows.map(row=>({...row,source_updated_at:"2026-12-15T09:00:00Z"})),opts),null);
  assert.equal(deriveProviderBaseline(rows.map(row=>({...row,provider_product:"oddscomparison-regular-v1"})),opts),null);
  assert.equal(deriveProviderBaseline(rows.map(row=>({...row,actual_specifiers:"total=3.5"})),opts),null);
});

test("pair-level playable guard closes both sides outside inclusive 1.15-10.00",()=>{
  assert.equal(isPlayableTwoWayOddsPair("SOCCER_TOTALS_2WAY",[
    {key:"OVER",oddsDecimal:"1.15"},{key:"UNDER",oddsDecimal:"10.00"}]),true);
  assert.equal(isPlayableTwoWayOddsPair("SOCCER_TOTALS_2WAY",[
    {key:"OVER",oddsDecimal:"1.01"},{key:"UNDER",oddsDecimal:"60.81"}]),false);
  assert.equal(isPlayableTwoWayOddsPair("SOCCER_ASIAN_HANDICAP_2WAY",[
    {key:"HOME_HANDICAP",oddsDecimal:"1.50"},{key:"AWAY_HANDICAP",oddsDecimal:"10.01"}]),false);
  assert.equal(isPlayableTwoWayOddsPair("SOCCER_1X2_3WAY",[]),true);
});

test("three risk limits are required and enforced on aggregate exposure",()=>{
  const limits=readSportsbookRiskGuardLimits({
    SPORTSBOOK_MAX_STAKE:"1000000",
    SPORTSBOOK_MAX_MEMBER_EXPOSURE:"5000000",
    SPORTSBOOK_MAX_MARKET_LIABILITY:"10000000"
  });
  assert.equal(limits.configured,true);
  assert.equal(assertSportsbookRiskExposure({
    stake:100000,maxStake:limits.maxStake,currentMemberExposure:0,newMemberExposure:200000,
    maxMemberExposure:limits.maxMemberExposure,currentMarketLiability:0,newMarketLiability:200000,
    maxMarketLiability:limits.maxMarketLiability
  }),true);
  for(const patch of [
    {stake:1000001},
    {currentMemberExposure:4900000,newMemberExposure:200000},
    {currentMarketLiability:9900000,newMarketLiability:200000}
  ]) assert.throws(()=>assertSportsbookRiskExposure({
    stake:100000,maxStake:1000000,currentMemberExposure:0,newMemberExposure:200000,
    maxMemberExposure:5000000,currentMarketLiability:0,newMarketLiability:200000,
    maxMarketLiability:10000000,...patch
  }));
  assert.equal(readSportsbookRiskGuardLimits({}).configured,false);
});


test("provider baseline covers FT and HT 1X2, Asian Handicap and totals with exact line matching",()=>{
  const eventId="sr:sport_event:456";
  const cases=[
    {marketCode:"SOCCER_1X2_3WAY",lineValue:null,specifiers:"",outcomes:["HOME","DRAW","AWAY"],lines:[null,null,null]},
    {marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:0.25,specifiers:"hcp=0.25",
      outcomes:["HOME_HANDICAP","AWAY_HANDICAP"],lines:[0.25,-0.25]},
    {marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.5,specifiers:"total=2.5",
      outcomes:["OVER","UNDER"],lines:[2.5,2.5]}
  ];
  for(const periodCode of ["FT","HT"]){
    const providerProduct=periodCode==="FT"?"oddscomparison-prematch-v2":"oddscomparison-regular-v1";
    // The current Regular v1 repository contract ingests HT market 102 (1X2) only.
    // FT V2 carries the complete 1X2/AH/O-U set; unsupported HT lines remain closed.
    const periodCases=periodCode==="FT"?cases:cases.slice(0,1);
    for(const item of periodCases){
      const rows=item.outcomes.map((outcome,index)=>({
        provider_event_id:eventId,provider_product:providerProduct,period_code:periodCode,
        market_code:item.marketCode,outcomes:Object.fromEntries(item.outcomes.map(code=>[code,code])),
        expected_specifiers:item.specifiers,actual_specifiers:item.specifiers,
        market_live:false,market_active:true,price_active:true,provider_book_id:"book-"+periodCode,
        outcome_type:outcome,odds_decimal:index===0?"1.90":"1.95",line_value:item.lines[index],
        source_updated_at:"2026-12-15T10:00:00Z"
      }));
      const result=deriveProviderBaseline(rows,{
        eventId,marketCode:item.marketCode,periodCode,lineValue:item.lineValue,
        now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300
      });
      assert.ok(result,periodCode+" "+item.marketCode+" should resolve a complete provider pair");
      assert.equal(result.providerProduct,providerProduct);
      assert.equal(result.periodCode,periodCode);
      assert.equal(result.booksUsed,1);
      assert.equal(result.selections.length,item.outcomes.length);
      assert.ok(Math.abs(result.selections.reduce((sum,row)=>sum+row.fairProbability,0)-1)<1e-12);
      assert.equal(deriveProviderBaseline(rows,{
        eventId,marketCode:item.marketCode,periodCode,lineValue:item.lineValue,
        now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300
      }).providerProduct,providerProduct);
      const wrongProduct=rows.map(row=>({...row,provider_product:periodCode==="FT"?
        "oddscomparison-regular-v1":"oddscomparison-prematch-v2"}));
      assert.equal(deriveProviderBaseline(wrongProduct,{
        eventId,marketCode:item.marketCode,periodCode,lineValue:item.lineValue,
        now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300
      }),null);
      if(item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"){
        const wrongLine=rows.map((row,index)=>({...row,line_value:index===0?0.5:-0.5}));
        assert.equal(deriveProviderBaseline(wrongLine,{
          eventId,marketCode:item.marketCode,periodCode,lineValue:item.lineValue,
          now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300
        }),null);
      }
    }
  }
});


test("HT AH and totals fail closed until the Regular v1 feed normalizer supports them",()=>{
  for(const marketCode of ["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"]){
    assert.equal(deriveProviderBaseline([],{
      eventId:"sr:sport_event:456",marketCode,periodCode:"HT",
      lineValue:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?0.25:2.5,
      now:Date.parse("2026-12-15T10:01:00Z"),maxAgeSeconds:300
    }),null);
  }
});
