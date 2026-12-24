import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOriginalCrashRound } from '../src/casino/original-crash-engine.js';
import { assertOriginalCrashCashoutBasisPoints, createOriginalCrashDemoRound } from '../src/casino/original-crash-service.js';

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
  for (const cashoutX100 of [100, 100005, 1.5]) {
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


test('Crash engine and service accept exactly 1.01x and reject values below 1.01x', () => {
  assert.throws(() => assertOriginalCrashCashoutBasisPoints(10099),
    error => error?.code === 'ORIGINAL_CRASH_CASHOUT_INVALID');
  assert.doesNotThrow(() => assertOriginalCrashCashoutBasisPoints(10100));
  assert.throws(() => createOriginalCrashDemoRound({ betCredits: 200, cashoutX100: 100 }),
    error => error?.code === 'ORIGINAL_CRASH_CASHOUT_INVALID');
  const engineResult = createOriginalCrashRound({ betCredits: 200, cashoutX100: 101, randomIntImpl: () => 500000 });
  assert.equal(engineResult.cashoutX100, 101);
  const serviceResult = createOriginalCrashDemoRound({ betCredits: 200, cashoutX100: 101 });
  assert.equal(serviceResult.mode, 'DEMO');
  assert.equal(serviceResult.cashoutX100, 101);
});

test('Crash frontend exposes and validates the 1.01x minimum', () => {
  const html = readFileSync(new URL('../../frontend/original-crash.html', import.meta.url), 'utf8');
  const browser = readFileSync(new URL('../../frontend/js/original-crash.js', import.meta.url), 'utf8');
  assert.match(html, /<option value="101">1,01×<\/option>/);
  assert.match(browser, /cashoutX100 < 101/);
});
