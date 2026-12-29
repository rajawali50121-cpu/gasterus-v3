import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bankerShouldDraw,
  calculateBaccaratPayout,
  createOriginalBaccaratRound
} from '../src/casino/original-baccarat-engine.js';

test('Baccarat deals unique cards and returns valid server-resolved totals', () => {
  const result = createOriginalBaccaratRound({
    betCredits: 200,
    betSide: 'PLAYER',
    randomIntImpl: (min, max) => min
  });
  const cards = [...result.playerCards, ...result.bankerCards];
  const identities = cards.map(card => card.rank + card.suit);
  assert.equal(new Set(identities).size, cards.length);
  assert.ok(cards.length >= 4 && cards.length <= 6);
  assert.ok(result.playerTotal >= 0 && result.playerTotal <= 9);
  assert.ok(result.bankerTotal >= 0 && result.bankerTotal <= 9);
  assert.ok(['PLAYER', 'BANKER', 'TIE'].includes(result.winner));
  assert.equal(result.mode, 'DEMO');
});

test('Baccarat banker third-card rules follow standard draw table', () => {
  assert.equal(bankerShouldDraw(2, true, 9), true);
  assert.equal(bankerShouldDraw(3, true, 8), false);
  assert.equal(bankerShouldDraw(3, true, 7), true);
  assert.equal(bankerShouldDraw(4, true, 1), false);
  assert.equal(bankerShouldDraw(4, true, 2), true);
  assert.equal(bankerShouldDraw(5, true, 3), false);
  assert.equal(bankerShouldDraw(5, true, 4), true);
  assert.equal(bankerShouldDraw(6, true, 5), false);
  assert.equal(bankerShouldDraw(6, true, 6), true);
  assert.equal(bankerShouldDraw(7, true, 9), false);
  assert.equal(bankerShouldDraw(5, false), true);
  assert.equal(bankerShouldDraw(6, false), false);
});

test('Baccarat payout rules handle Player, Banker, Tie and push', () => {
  assert.equal(calculateBaccaratPayout({ betCredits: 200, betSide: 'PLAYER', winner: 'PLAYER' }), 400);
  assert.equal(calculateBaccaratPayout({ betCredits: 200, betSide: 'BANKER', winner: 'BANKER' }), 390);
  assert.equal(calculateBaccaratPayout({ betCredits: 200, betSide: 'TIE', winner: 'TIE' }), 1800);
  assert.equal(calculateBaccaratPayout({ betCredits: 200, betSide: 'PLAYER', winner: 'TIE' }), 200);
  assert.equal(calculateBaccaratPayout({ betCredits: 200, betSide: 'BANKER', winner: 'PLAYER' }), 0);
});

test('Baccarat rejects invalid bet, side and RNG values', () => {
  assert.throws(
    () => createOriginalBaccaratRound({ betCredits: 21, betSide: 'PLAYER' }),
    error => error?.code === 'ORIGINAL_BACCARAT_BET_INVALID'
  );
  assert.throws(
    () => createOriginalBaccaratRound({ betCredits: 200, betSide: 'HOUSE' }),
    error => error?.code === 'ORIGINAL_BACCARAT_SIDE_INVALID'
  );
  assert.throws(
    () => createOriginalBaccaratRound({ betCredits: 200, betSide: 'PLAYER', randomIntImpl: () => 999 }),
    error => error?.code === 'ORIGINAL_BACCARAT_RNG_INVALID'
  );
});
