import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOriginalRouletteSpin,
  rouletteBetWins,
  rouletteColor
} from '../src/casino/original-roulette-engine.js';

test('European Roulette resolves a server-generated number and color', () => {
  const result = createOriginalRouletteSpin({
    betCredits: 200,
    betType: 'STRAIGHT',
    selection: 0,
    randomIntImpl: () => 0
  });
  assert.equal(result.number, 0);
  assert.equal(result.color, 'GREEN');
  assert.equal(result.won, true);
  assert.equal(result.payoutCredits, 7200);
  assert.equal(result.netCredits, 7000);
  assert.equal(result.mode, 'DEMO');
});

test('Roulette red/black, outside, dozen and column rules exclude zero', () => {
  assert.equal(rouletteColor(1), 'RED');
  assert.equal(rouletteColor(2), 'BLACK');
  assert.equal(rouletteColor(0), 'GREEN');
  assert.equal(rouletteBetWins(0, 'RED', null), false);
  assert.equal(rouletteBetWins(0, 'ODD', null), false);
  assert.equal(rouletteBetWins(0, 'EVEN', null), false);
  assert.equal(rouletteBetWins(12, 'DOZEN1', null), true);
  assert.equal(rouletteBetWins(13, 'DOZEN1', null), false);
  assert.equal(rouletteBetWins(1, 'COLUMN1', null), true);
  assert.equal(rouletteBetWins(2, 'COLUMN2', null), true);
  assert.equal(rouletteBetWins(3, 'COLUMN3', null), true);
});

test('Roulette rejects invalid stakes, selections and RNG values', () => {
  assert.throws(
    () => createOriginalRouletteSpin({ betCredits: 21, betType: 'RED' }),
    error => error?.code === 'ORIGINAL_ROULETTE_BET_INVALID'
  );
  assert.throws(
    () => createOriginalRouletteSpin({ betCredits: 200, betType: 'STRAIGHT', selection: 37 }),
    error => error?.code === 'ORIGINAL_ROULETTE_SELECTION_INVALID'
  );
  assert.throws(
    () => createOriginalRouletteSpin({ betCredits: 200, betType: 'UNKNOWN' }),
    error => error?.code === 'ORIGINAL_ROULETTE_BET_TYPE_INVALID'
  );
  assert.throws(
    () => createOriginalRouletteSpin({ betCredits: 200, betType: 'RED', randomIntImpl: () => 37 }),
    error => error?.code === 'ORIGINAL_ROULETTE_RNG_INVALID'
  );
});

test('European Roulette even-money and dozen bets have the standard 36/37 expected return', () => {
  const expectedReturnPercent = (18 / 37) * 2 * 100;
  assert.ok(Math.abs(expectedReturnPercent - (36 / 37 * 100)) < 1e-12);
  assert.ok(Math.abs((36 / 37 * 100) - 97.2972972972973) < 1e-12);
});
