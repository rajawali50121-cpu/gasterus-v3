import test from "node:test";
import assert from "node:assert/strict";
import { selectFixtureBatchPage, isColdStartFixture, shouldShadowColdStartFixture } from "../src/sportsbook-next/internal-model-fixture-batch.js";

test("fixture batch includes every eligible fixture when the limit is large enough", () => {
  const rows=Array.from({length:39},(_,index)=>"event-"+index);
  for(const batchSequence of [1,2,3,17]) {
    assert.deepEqual(selectFixtureBatchPage(rows,{limit:100,batchSequence}),rows);
  }
});

test("fixture batch rotates through complete non-overlapping pages and wraps", () => {
  const rows=Array.from({length:39},(_,index)=>"event-"+index);
  const first=selectFixtureBatchPage(rows,{limit:16,batchSequence:1});
  const second=selectFixtureBatchPage(rows,{limit:16,batchSequence:2});
  const third=selectFixtureBatchPage(rows,{limit:16,batchSequence:3});
  assert.equal(first.length,16);
  assert.equal(second.length,16);
  assert.equal(third.length,7);
  assert.deepEqual([...first,...second,...third],rows);
  assert.deepEqual(selectFixtureBatchPage(rows,{limit:16,batchSequence:4}),first);
});

test("fixture batch validates paging inputs and handles an empty eligible set", () => {
  assert.deepEqual(selectFixtureBatchPage([],{limit:100,batchSequence:1}),[]);
  assert.throws(()=>selectFixtureBatchPage([], {limit:0,batchSequence:1}),{
    message:"INTERNAL_MODEL_FIXTURE_BATCH_INPUT_INVALID"
  });
  assert.throws(()=>selectFixtureBatchPage([], {limit:10,batchSequence:0}),{
    message:"INTERNAL_MODEL_FIXTURE_BATCH_INPUT_INVALID"
  });
});


test("cold-start fixtures are shadowed without a market-specific baseline", () => {
  assert.equal(isColdStartFixture({homeMatches:0,awayMatches:0}),true);
  assert.equal(isColdStartFixture({homeMatches:2,awayMatches:1}),true);
  assert.equal(isColdStartFixture({homeMatches:3,awayMatches:0}),false);
  assert.equal(shouldShadowColdStartFixture({
    homeMatches:0,awayMatches:0,hasMarketSpecificBaseline:false
  }),true);
  assert.equal(shouldShadowColdStartFixture({
    homeMatches:1,awayMatches:2,hasMarketSpecificBaseline:true
  }),false);
  assert.equal(shouldShadowColdStartFixture({
    homeMatches:3,awayMatches:0,hasMarketSpecificBaseline:false
  }),false);
});

test("cold-start policy rejects missing or invalid sample counts", () => {
  assert.throws(()=>isColdStartFixture({homeMatches:null,awayMatches:0}),{
    message:"INTERNAL_MODEL_COLD_START_INPUT_INVALID"
  });
  assert.throws(()=>shouldShadowColdStartFixture({
    homeMatches:0,awayMatches:0,hasMarketSpecificBaseline:"yes"
  }),{
    message:"INTERNAL_MODEL_COLD_START_INPUT_INVALID"
  });
});
