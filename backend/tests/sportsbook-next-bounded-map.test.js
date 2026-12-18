import test from "node:test";
import assert from "node:assert/strict";
import { mapWithConcurrency } from "../src/sportsbook-next/bounded-map.js";

test("bounded map preserves input order while limiting active work", async () => {
  let active = 0;
  let maximumActive = 0;
  const results = await mapWithConcurrency([30, 5, 15, 1, 20, 10], 3, async value => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise(resolve => setTimeout(resolve, value));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [60, 10, 30, 2, 40, 20]);
  assert.equal(maximumActive, 3);
});

test("bounded map stops scheduling new tasks after shutdown is requested", async () => {
  let stopping = false;
  const started = [];
  const results = await mapWithConcurrency([1, 2, 3, 4], 1, async value => {
    started.push(value);
    stopping = true;
    return value;
  }, { shouldStop: () => stopping });
  assert.deepEqual(started, [1]);
  assert.equal(results[0], 1);
  assert.equal(results[1], undefined);
  assert.equal(results[2], undefined);
  assert.equal(results[3], undefined);
});

test("bounded map accepts an empty task list", async () => {
  assert.deepEqual(await mapWithConcurrency([], 4, async value => value), []);
});

test("bounded map rejects invalid concurrency and mapper arguments", async () => {
  await assert.rejects(mapWithConcurrency([1], 0, async value => value), {
    name: "TypeError",
    message: "BOUNDED_MAP_INPUT_INVALID"
  });
  await assert.rejects(mapWithConcurrency([1], 1, null), {
    name: "TypeError",
    message: "BOUNDED_MAP_INPUT_INVALID"
  });
});
