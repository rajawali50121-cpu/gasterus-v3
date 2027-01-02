import test from "node:test";
import assert from "node:assert/strict";
import { buildBaselineMarkets, blendBaselineProbabilities } from "../src/sportsbook-next/baseline-pricing.js";

const eventId = "sr:sport_event:12345";
const marketKey = "regular-v1:102|1x2_half_time";
const sourceUpdatedAt = "2026-12-20T10:00:00.000Z";

function rowsForBook(bookId, odds = { home: 2.1, draw: 3.4, away: 3.8 }) {
  return Object.entries(odds).map(([outcome_type, odds_decimal]) => ({
    provider_event_id: eventId,
    provider_market_id: "102",
    provider_market_key: marketKey,
    market_name: "1x2_half_time",
    market_line_value: null,
    specifiers: "",
    provider_product: "oddscomparison-regular-v1",
    provider_book_id: bookId,
    outcome_type,
    odds_decimal: String(odds_decimal),
    source_updated_at: sourceUpdatedAt
  }));
}

test("Regular v1 HT 1X2 baseline is de-vigged per complete bookmaker", () => {
  const baselines = buildBaselineMarkets(rowsForBook("book-a"), {
    now: Date.parse("2026-12-20T10:01:00.000Z")
  });
  const [baseline] = baselines.get(eventId);
  assert.equal(baseline.marketCode, "SOCCER_1X2_3WAY");
  assert.equal(baseline.periodCode, "HT");
  assert.equal(baseline.bookCount, 1);
  assert.ok(Math.abs(baseline.selections.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-10);
  assert.ok(baseline.selections.every(item => item.fairProbability > 0 && item.fairProbability < 1));
});

test("incomplete bookmaker and stale baseline rows are not used", () => {
  const incomplete = rowsForBook("book-incomplete").slice(0, 2);
  const stale = rowsForBook("book-stale").map(row => ({
    ...row,
    source_updated_at: "2026-12-10T10:00:00.000Z"
  }));
  const baselines = buildBaselineMarkets([...incomplete, ...stale], {
    now: Date.parse("2026-12-20T10:01:00.000Z")
  });
  assert.equal(baselines.has(eventId), false);
});

test("internal model blend is bounded and normalized against fair baseline", () => {
  const baselineSelections = [
    { selectionCode: "HOME", fairProbability: 0.5 },
    { selectionCode: "DRAW", fairProbability: 0.3 },
    { selectionCode: "AWAY", fairProbability: 0.2 }
  ];
  const modelSelections = [
    { selectionCode: "HOME", fairProbability: 0.2 },
    { selectionCode: "DRAW", fairProbability: 0.3 },
    { selectionCode: "AWAY", fairProbability: 0.5 }
  ];
  const blended = blendBaselineProbabilities({
    baselineSelections, modelSelections, modelBlendBps: 1000
  });
  assert.ok(blended[0].fairProbability < 0.5);
  assert.ok(blended[2].fairProbability > 0.2);
  assert.ok(Math.abs(blended.reduce((sum, item) => sum + item.fairProbability, 0) - 1) < 1e-10);
  assert.throws(() => blendBaselineProbabilities({
    baselineSelections, modelSelections, modelBlendBps: 5001
  }), { message: "ODDS_COMPARISON_BLEND_INPUT_INVALID" });
});


function rowsForRegularMarket({marketId,marketName,marketKey,marketLineValue,bookId,odds}) {
  const specifiers=marketId==="3"?`total=${marketLineValue}`:
    marketId==="5"?`handicap=${marketLineValue}`:"";
  return Object.entries(odds).map(([outcome_type,odds_decimal])=>({
    provider_event_id:eventId,
    provider_market_id:marketId,
    provider_market_key:marketKey,
    market_name:marketName,
    provider_product:"oddscomparison-regular-v1",
    market_line_value:marketLineValue,
    specifiers,
    provider_book_id:bookId,
    outcome_type,
    odds_decimal:String(odds_decimal),
    source_updated_at:sourceUpdatedAt
  }));
}

test("Regular v1 FT 1X2, totals and Asian Handicap baselines use exact market identity and line",()=>{
  const rows=[
    ...rowsForRegularMarket({
      marketId:"2",marketName:"3way",marketKey:"regular-v1:2|3way",
      marketLineValue:null,bookId:"ft-1x2",
      odds:{home:2.1,draw:3.4,away:3.8}
    }),
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=2.5",
      marketLineValue:"2.5",bookId:"totals-25",
      odds:{over:1.9,under:1.95}
    }),
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=2.75",
      marketLineValue:"2.75",bookId:"totals-275",
      odds:{over:2.05,under:1.8}
    }),
    ...rowsForRegularMarket({
      marketId:"5",marketName:"asian_handicap",marketKey:"regular-v1:5|asian_handicap|handicap=0.5",
      marketLineValue:"0.5",bookId:"ah-05",
      odds:{home:1.92,away:1.94}
    }),
    ...rowsForRegularMarket({
      marketId:"5",marketName:"handicap",marketKey:"regular-v1:5|handicap|handicap=1",
      marketLineValue:"1",bookId:"three-way-handicap",
      odds:{home:1.9,draw:3.2,away:4.1}
    })
  ];
  const baselines=buildBaselineMarkets(rows,{now:Date.parse("2026-12-20T10:01:00.000Z")}).get(eventId);
  assert.equal(baselines.length,4);
  const ft=baselines.find(item=>item.marketCode==="SOCCER_1X2_3WAY"&&item.periodCode==="FT");
  assert.equal(ft.lineValue,null);
  assert.deepEqual(ft.selections.map(item=>item.selectionCode),["HOME","DRAW","AWAY"]);
  const total25=baselines.find(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===2.5);
  const total275=baselines.find(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===2.75);
  assert.equal(total25.bookCount,1);
  assert.equal(total275.bookCount,1);
  const handicap=baselines.find(item=>item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY");
  assert.equal(handicap.lineValue,0.5);
  assert.deepEqual(handicap.selections.map(item=>item.selectionCode),["HOME_HANDICAP","AWAY_HANDICAP"]);
  assert.equal(baselines.some(item=>item.providerMarketKeys.some(key=>key.includes("|handicap=1"))),false);
});

test("Regular v1 retains high O/U lines while keeping Asian Handicap range bounded",()=>{
  const rows=[
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=4.5",
      marketLineValue:"4.5",bookId:"totals-45",odds:{over:2.1,under:1.7}
    }),
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=5.5",
      marketLineValue:"5.5",bookId:"totals-55",odds:{over:2.8,under:1.4}
    }),
    ...rowsForRegularMarket({
      marketId:"5",marketName:"asian_handicap",marketKey:"regular-v1:5|asian_handicap|handicap=4.25",
      marketLineValue:"4.25",bookId:"ah-425",odds:{home:1.9,away:1.9}
    })
  ];
  const baselines=buildBaselineMarkets(rows,{now:Date.parse("2026-12-20T10:01:00.000Z")}).get(eventId);
  assert.ok(baselines.some(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===4.5));
  assert.ok(baselines.some(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===5.5));
  assert.equal(baselines.some(item=>item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&item.lineValue===4.25),false);
});

test("Regular v1 retains high O/U lines while keeping Asian Handicap range bounded",()=>{
  const rows=[
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=4.5",
      marketLineValue:"4.5",bookId:"totals-45",odds:{over:2.1,under:1.7}
    }),
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=5.5",
      marketLineValue:"5.5",bookId:"totals-55",odds:{over:2.8,under:1.4}
    }),
    ...rowsForRegularMarket({
      marketId:"5",marketName:"asian_handicap",marketKey:"regular-v1:5|asian_handicap|handicap=4.25",
      marketLineValue:"4.25",bookId:"ah-425",odds:{home:1.9,away:1.9}
    })
  ];
  const baselines=buildBaselineMarkets(rows,{now:Date.parse("2026-12-20T10:01:00.000Z")}).get(eventId);
  assert.ok(baselines.some(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===4.5));
  assert.ok(baselines.some(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.lineValue===5.5));
  assert.equal(baselines.some(item=>item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&item.lineValue===4.25),false);
});

test("Regular v1 line baselines require complete matching outcomes and reject mismatched market names",()=>{
  const rows=[
    ...rowsForRegularMarket({
      marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=2.5",
      marketLineValue:"2.5",bookId:"over-only",odds:{over:1.9}
    }),
    ...rowsForRegularMarket({
      marketId:"5",marketName:"handicap",marketKey:"regular-v1:5|asian_handicap|handicap=0.5",
      marketLineValue:"0.5",bookId:"wrong-name",odds:{home:1.9,away:1.9}
    })
  ];
  assert.equal(buildBaselineMarkets(rows,{now:Date.parse("2026-12-20T10:01:00.000Z")}).has(eventId),false);
});


test("Regular v1 line baselines reject specifier or payload-line disagreement",()=>{
  const mismatchedTotal=rowsForRegularMarket({
    marketId:"3",marketName:"total",marketKey:"regular-v1:3|total|total=2.5",
    marketLineValue:"2.5",bookId:"total-mismatch",odds:{over:1.9,under:1.95}
  }).map(row=>({...row,market_line_value:"2.75"}));
  const mismatchedHandicap=rowsForRegularMarket({
    marketId:"5",marketName:"asian_handicap",marketKey:"regular-v1:5|asian_handicap|handicap=0.5",
    marketLineValue:"0.5",bookId:"handicap-mismatch",odds:{home:1.9,away:1.95}
  }).map(row=>({...row,specifiers:"handicap=0.25"}));
  const baselines=buildBaselineMarkets([...mismatchedTotal,...mismatchedHandicap],{
    now:Date.parse("2026-12-20T10:01:00.000Z")
  });
  assert.equal(baselines.has(eventId),false);
});
