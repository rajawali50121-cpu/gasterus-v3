import test from 'node:test';
import assert from 'node:assert/strict';
import { createOriginalSlotSpin, ORIGINAL_SLOT_CONFIG } from '../src/casino/original-slot-engine.js';

test('original slot resolves a server-generated 5x3 grid across 20 paylines', () => {
  let calls = 0;
  const result = createOriginalSlotSpin({
    betCredits: 200,
    roundId: 'test-round-1',
    randomIntImpl: (min, max) => { calls += 1; assert.equal(min, 0); return 0 % max; }
  });

  assert.equal(calls, 5);
  assert.equal(result.roundId, 'test-round-1');
  assert.equal(result.mode, 'DEMO');
  assert.equal(result.currency, 'DEMO_CREDIT');
  assert.equal(result.grid.length, 5);
  assert.ok(result.grid.every(reel => reel.length === 3));
  assert.equal(ORIGINAL_SLOT_CONFIG.paylines, 20);
  assert.ok(Number.isSafeInteger(result.winCredits));
  assert.equal(result.stakeCredits, 200);
});

test('original slot rejects non-integer, fractional, out-of-range and non-step demo bets', () => {
  for (const betCredits of [undefined, 0, -20, 21, 19, 100001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => createOriginalSlotSpin({ betCredits }),
      error => error?.code === 'ORIGINAL_SLOT_BET_INVALID'
    );
  }
});

test('free spins do not debit demo stake and preserve integer payout accounting', () => {
  const result = createOriginalSlotSpin({
    betCredits: 1000,
    freeSpin: true,
    randomIntImpl: () => 0
  });
  assert.equal(result.stakeCredits, 0);
  assert.equal(result.freeSpin, true);
  assert.equal(result.netCredits, result.winCredits);
  assert.ok(Number.isSafeInteger(result.winCredits));
});

test('four scatters award one free spin, five or more cap at five, and bonus spins do not retrigger', () => {
  const stops3 = [13, 13, 13, 0, 0];
  let index = 0;
  const three = createOriginalSlotSpin({
    betCredits: 200,
    randomIntImpl: () => stops3[index++]
  });
  assert.equal(three.scatterCount, 3);
  assert.equal(three.freeSpinsAwarded, 0);

  const stops4 = [13, 13, 12, 0, 0];
  index = 0;
  const four = createOriginalSlotSpin({
    betCredits: 200,
    randomIntImpl: () => stops4[index++]
  });
  assert.equal(four.scatterCount, 4);
  assert.equal(four.freeSpinsAwarded, 1);

  const stopsMany = [13, 13, 12, 11, 10];
  index = 0;
  const many = createOriginalSlotSpin({
    betCredits: 200,
    randomIntImpl: () => stopsMany[index++]
  });
  assert.equal(many.scatterCount, 8);
  assert.equal(many.freeSpinsAwarded, 5);

  index = 0;
  const bonus = createOriginalSlotSpin({
    betCredits: 200,
    freeSpin: true,
    randomIntImpl: () => stopsMany[index++]
  });
  assert.equal(bonus.freeSpinsAwarded, 0);
});

test('invalid RNG output fails closed rather than choosing a browser-controlled result', () => {
  assert.throws(
    () => createOriginalSlotSpin({ betCredits: 200, randomIntImpl: () => 999 }),
    error => error?.code === 'ORIGINAL_SLOT_RNG_INVALID'
  );
});

test('slot engine rejects malformed free-spin flags and RNG providers', () => {
  assert.throws(
    () => createOriginalSlotSpin({ betCredits: 200, freeSpin: 'yes' }),
    error => error?.code === 'ORIGINAL_SLOT_MODE_INVALID'
  );
  assert.throws(
    () => createOriginalSlotSpin({ betCredits: 200, randomIntImpl: null }),
    error => error?.code === 'ORIGINAL_SLOT_RNG_UNAVAILABLE'
  );
});

test('slot outcomes do not expose random stop positions or a client-supplied grid', () => {
  const result = createOriginalSlotSpin({ betCredits: 200, randomIntImpl: () => 0 });
  assert.equal(Object.hasOwn(result, 'stops'), false);
  assert.equal(Object.hasOwn(result, 'seed'), false);
  assert.equal(Object.hasOwn(result, 'random'), false);
});
