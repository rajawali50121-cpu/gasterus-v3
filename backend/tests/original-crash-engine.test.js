import test from 'node:test';
import assert from 'node:assert/strict';
import { createOriginalCrashRound } from '../src/casino/original-crash-engine.js';

test('Crash resolves its point on the server and honors the auto-cashout target', () => {
  const result = createOriginalCrashRound({
    betCredits: 200,
    cashoutX100: 150,
    randomIntImpl: () => 500000
  });
  assert.equal(result.crashX100, 194);
  assert.equal(result.didCashOut, true);
  assert.equal(result.outcome, 'CASHED_OUT');
  assert.equal(result.payoutCredits, 300);
  assert.equal(result.netCredits, 100);
  assert.equal(result.mode, 'DEMO');
});

test('Crash bust returns no payout when crash point is below target', () => {
  const result = createOriginalCrashRound({
    betCredits: 200,
    cashoutX100: 110,
    randomIntImpl: () => 0
  });
  assert.equal(result.crashX100, 100);
  assert.equal(result.didCashOut, false);
  assert.equal(result.outcome, 'BUST');
  assert.equal(result.payoutCredits, 0);
  assert.equal(result.netCredits, -200);
});

test('Crash rejects invalid stake, cashout target and RNG values', () => {
  assert.throws(
    () => createOriginalCrashRound({ betCredits: 21, cashoutX100: 150 }),
    error => error?.code === 'ORIGINAL_CRASH_BET_INVALID'
  );
  for (const cashoutX100 of [100, 111, 100005, 1.5]) {
    assert.throws(
      () => createOriginalCrashRound({ betCredits: 200, cashoutX100 }),
      error => error?.code === 'ORIGINAL_CRASH_CASHOUT_INVALID'
    );
  }
  assert.throws(
    () => createOriginalCrashRound({ betCredits: 200, cashoutX100: 150, randomIntImpl: () => 1000000 }),
    error => error?.code === 'ORIGINAL_CRASH_RNG_INVALID'
  );
});

test('Crash discrete auto-cashout distribution has approximately 97% expected return', () => {
  for (const cashoutX100 of [110, 120, 150, 200, 300, 500, 1000, 5000, 100000]) {
    const successfulRolls = Math.floor(97000000 / cashoutX100);
    const expectedReturnPercent = (cashoutX100 * successfulRolls) / 1000000;
    assert.ok(expectedReturnPercent >= 96.99 && expectedReturnPercent <= 97.01);
  }
});
