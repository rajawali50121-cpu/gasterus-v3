import test from "node:test";
import assert from "node:assert/strict";
import { buildBaselineMarkets, blendBaselineProbabilities } from "../src/sportsbook-next/baseline-pricing.js";

const NOW=Date.parse("2026-12-16T12:00:00.000Z");
const EVENT="sr:sport_event:900001";
const timestamp=new Date(NOW-60_000).toISOString();
function row(marketId,marketKey,bookId,outcomeType,odds,extras={}) {
  return {provider_event_id:EVENT,provider_market_id:marketId,provider_market_key:marketKey,
    provider_book_id:bookId,outcome_type:outcomeType,odds_decimal:String(odds),
    source_updated_at:timestamp,provider_product:"oddscomparison-regular-v1",...extras};
}
test("Regular v1 market 102 maps only to HT 1X2 and de-vigs complete books",()=>{
  const rows=[
    row("102","regular-v1:102|1x2_half_time","book-a","home",2.1),
    row("102","regular-v1:102|1x2_half_time","book-a","draw",2.9),
    row("102","regular-v1:102|1x2_half_time","book-a","away",4.2),
    row("102","regular-v1:102|1x2_half_time","book-b","home",2.0),
    row("102","regular-v1:102|1x2_half_time","book-b","draw",3.0),
    row("102","regular-v1:102|1x2_half_time","book-b","away",4.0)
  ];
  const baseline=buildBaselineMarkets(rows,{now:NOW}).get(EVENT)?.[0];
  assert.equal(baseline.periodCode,"HT");
  assert.equal(baseline.marketCode,"SOCCER_1X2_3WAY");
  assert.equal(baseline.source,"ODDS_COMPARISON_REGULAR_V1");
  assert.equal(baseline.bookCount,2);
  assert.equal(Date.parse(baseline.validUntil),Date.parse(timestamp)+78*60*60*1000);
  assert.deepEqual(baseline.selections.map(x=>x.selectionCode),["HOME","DRAW","AWAY"]);
  assert.ok(Math.abs(baseline.selections.reduce((s,x)=>s+x.fairProbability,0)-1)<1e-12);
});
test("unsupported provider market IDs and non-Regular sources are ignored",()=>{
  const unsupported=[
    row("1","provider:1","book","home",2.1),
    row("16","provider:16","book","home",2.1),
    row("18","provider:18","book","over",2.1),
    row("60","provider:60","book","home",2.1),
    row("102","other:102","book","home",2.1,{provider_product:"gasterus-internal"})
  ];
  assert.equal(buildBaselineMarkets(unsupported,{now:NOW}).size,0);
});
test("stale and incomplete Regular v1 books fail closed",()=>{
  const stale=new Date(NOW-79*60*60*1000).toISOString();
  const rows=[
    row("102","regular-v1:102|1x2_half_time","stale","home",2,{source_updated_at:stale}),
    row("102","regular-v1:102|1x2_half_time","stale","draw",3,{source_updated_at:stale}),
    row("102","regular-v1:102|1x2_half_time","stale","away",4,{source_updated_at:stale}),
    row("102","regular-v1:102|1x2_half_time","incomplete","home",2),
    row("102","regular-v1:102|1x2_half_time","incomplete","draw",3)
  ];
  assert.equal(buildBaselineMarkets(rows,{now:NOW}).size,0);
});
test("model blend is bounded, normalized and requires complete matching probabilities",()=>{
  const baselineSelections=[{selectionCode:"HOME",fairProbability:.5},{selectionCode:"DRAW",fairProbability:.25},{selectionCode:"AWAY",fairProbability:.25}];
  const modelSelections=[{key:"HOME",fairProbability:.6},{key:"DRAW",fairProbability:.2},{key:"AWAY",fairProbability:.2}];
  assert.deepEqual(blendBaselineProbabilities({baselineSelections}),baselineSelections);
  const blended=blendBaselineProbabilities({baselineSelections,modelSelections,modelBlendBps:1000});
  assert.ok(Math.abs(blended.reduce((s,x)=>s+x.fairProbability,0)-1)<1e-12);
  assert.ok(Math.abs(blended[0].fairProbability-.51)<1e-12);
  assert.throws(()=>blendBaselineProbabilities({baselineSelections,modelSelections:[],modelBlendBps:1000}),/ODDS_COMPARISON_MODEL_BLEND_UNAVAILABLE/);
  assert.throws(()=>blendBaselineProbabilities({baselineSelections,modelSelections,modelBlendBps:5001}),/ODDS_COMPARISON_BLEND_INPUT_INVALID/);
});
