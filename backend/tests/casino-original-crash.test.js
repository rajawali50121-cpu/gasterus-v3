import test from 'node:test';
import assert from 'node:assert/strict';
import { crashPointFromRandomIndex, playOriginalCrash } from '../src/casino/original-crash-engine.js';

test('crash point is bounded and monotonic across deterministic RNG inputs', () => {
  const low = crashPointFromRandomIndex(0);
  const middle = crashPointFromRandomIndex(500000);
  const high = crashPointFromRandomIndex(999999);
  assert.equal(low, 10000);
  assert.ok(middle > low);
  assert.equal(high, 100000);
  assert.ok(low <= middle && middle <= high);
});

test('cashout succeeds only when server crash point reaches target', () => {
  const win = playOriginalCrash({ bet: 100, targetMultiplierBp: 15000, randomIndex: () => 500000 });
  assert.equal(win.crashMultiplierBp, 19800);
  assert.equal(win.cashedOut, true);
  assert.equal(win.payout, 150);
  const loss = playOriginalCrash({ bet: 100, targetMultiplierBp: 25000, randomIndex: () => 500000 });
  assert.equal(loss.cashedOut, false);
  assert.equal(loss.payout, 0);
});

test('crash engine rejects invalid stake, target and RNG output', () => {
  assert.throws(() => playOriginalCrash({ bet: 0, targetMultiplierBp: 15000 }), { code: 'CASINO_CRASH_BET_INVALID' });
  assert.throws(() => playOriginalCrash({ bet: 10, targetMultiplierBp: 10000 }), { code: 'CASINO_CRASH_TARGET_INVALID' });
  assert.throws(() => playOriginalCrash({ bet: 10, targetMultiplierBp: 15000, randomIndex: () => 1000000 }), { code: 'CASINO_CRASH_RNG_INVALID' });
});
