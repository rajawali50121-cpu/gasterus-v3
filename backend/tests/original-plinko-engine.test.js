import test from 'node:test';
import assert from 'node:assert/strict';
import { createOriginalPlinkoDrop, PLINKO_MULTIPLIERS_X100 } from '../src/casino/original-plinko-engine.js';

test('Plinko resolves twelve server-generated directions into a bucket', () => {
  let calls = 0;
  const result = createOriginalPlinkoDrop({
    betCredits: 200,
    roundId: 'plinko-test-1',
    randomIntImpl: () => { calls += 1; return calls % 2; }
  });
  assert.equal(calls, 12);
  assert.equal(result.path.length, 12);
  assert.equal(result.bucket, result.path.filter(direction => direction === 'R').length);
  assert.equal(result.mode, 'DEMO');
  assert.equal(result.currency, 'DEMO_CREDIT');
  assert.equal(result.multiplierX100, PLINKO_MULTIPLIERS_X100[result.bucket]);
  assert.ok(Number.isSafeInteger(result.payoutCredits));
  assert.ok(Number.isSafeInteger(result.netCredits));
});

test('left and right edge buckets use the published symmetric multipliers', () => {
  const left = createOriginalPlinkoDrop({ betCredits: 200, randomIntImpl: () => 0 });
  const right = createOriginalPlinkoDrop({ betCredits: 200, randomIntImpl: () => 1 });
  assert.equal(left.bucket, 0);
  assert.equal(right.bucket, 12);
  assert.equal(left.multiplierX100, 1200);
  assert.equal(right.multiplierX100, 1200);
  assert.equal(left.payoutCredits, 2400);
  assert.equal(right.payoutCredits, 2400);
});

test('Plinko rejects invalid stakes and RNG values', () => {
  for (const betCredits of [undefined, 0, 21, 19, 100001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => createOriginalPlinkoDrop({ betCredits }),
      error => error?.code === 'ORIGINAL_PLINKO_BET_INVALID'
    );
  }
  assert.throws(
    () => createOriginalPlinkoDrop({ betCredits: 200, randomIntImpl: () => 2 }),
    error => error?.code === 'ORIGINAL_PLINKO_RNG_INVALID'
  );
  assert.throws(
    () => createOriginalPlinkoDrop({ betCredits: 200, randomIntImpl: null }),
    error => error?.code === 'ORIGINAL_PLINKO_RNG_UNAVAILABLE'
  );
});

test('Plinko bucket distribution has the documented exact expected return', () => {
  const binomialWeights = [1, 12, 66, 220, 495, 792, 924, 792, 495, 220, 66, 12, 1];
  const weightedMultiplierX100 = binomialWeights.reduce(
    (sum, weight, index) => sum + weight * PLINKO_MULTIPLIERS_X100[index],
    0
  ) / 4096;
  assert.equal(weightedMultiplierX100, 96.328125);
});
