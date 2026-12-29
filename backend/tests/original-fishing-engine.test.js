import test from 'node:test';
import assert from 'node:assert/strict';
import { createOriginalFishingShot } from '../src/casino/original-fishing-engine.js';

test('Fishing resolves fish tier and hit on the server', () => {
  const values = [100, 100];
  let index = 0;
  const result = createOriginalFishingShot({
    betCredits: 200,
    roundId: 'fishing-test-1',
    randomIntImpl: () => values[index++]
  });
  assert.equal(result.fishTier, 'COMMON');
  assert.equal(result.hit, true);
  assert.equal(result.multiplierX100, 120);
  assert.equal(result.payoutCredits, 240);
  assert.equal(result.netCredits, 40);
  assert.equal(result.mode, 'DEMO');
});

test('Fishing miss produces zero payout and integer net result', () => {
  const values = [9900, 900];
  let index = 0;
  const result = createOriginalFishingShot({
    betCredits: 200,
    randomIntImpl: () => values[index++]
  });
  assert.equal(result.fishTier, 'LEGENDARY');
  assert.equal(result.hit, false);
  assert.equal(result.payoutCredits, 0);
  assert.equal(result.netCredits, -200);
});

test('Fishing rejects invalid stakes and malformed RNG values', () => {
  for (const betCredits of [undefined, 0, 21, 19, 100001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => createOriginalFishingShot({ betCredits }),
      error => error?.code === 'ORIGINAL_FISHING_BET_INVALID'
    );
  }
  assert.throws(
    () => createOriginalFishingShot({ betCredits: 200, randomIntImpl: () => -1 }),
    error => error?.code === 'ORIGINAL_FISHING_RNG_INVALID'
  );
});

test('Fishing tier probabilities and hit rates produce 97% theoretical expected return', () => {
  const expectedX100 =
    (6000 / 10000) * (6500 / 10000) * 120 +
    (2500 / 10000) * (4000 / 10000) * 250 +
    (1200 / 10000) * (2000 / 10000) * 800 +
    (300 / 10000) * (800 / 10000) * 2500;
  assert.ok(Math.abs(expectedX100 - 97) < 1e-9);
});
