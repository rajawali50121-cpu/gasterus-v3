import test from "node:test";
import assert from "node:assert/strict";
import { selectFixtureBatchPage } from "../src/sportsbook-next/internal-model-fixture-batch.js";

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
