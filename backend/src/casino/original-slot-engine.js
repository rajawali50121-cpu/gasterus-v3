import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_SLOT_CONFIG = Object.freeze({
  code: 'GASTERUS_FORTUNE',
  title: 'GASTERUS Fortune',
  reels: 5,
  rows: 3,
  paylines: 20,
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20,
  freeSpinsByScatters: Object.freeze({ 3: 8, 4: 12, 5: 20 })
});

const REEL_STRIPS = Object.freeze([
  Object.freeze(['A','A','B','B','C','C','D','D','E','E','F','F','W','S','A','B','C','D','E','F']),
  Object.freeze(['A','B','B','C','C','D','D','E','E','F','F','W','W','S','A','B','C','D','E','F']),
  Object.freeze(['A','B','C','C','D','D','E','E','F','F','W','W','S','S','A','B','C','D','E','F']),
  Object.freeze(['A','B','C','D','D','E','E','F','F','W','W','S','S','A','B','C','D','E','F']),
  Object.freeze(['A','B','C','D','E','E','F','F','W','W','S','S','A','B','C','D','E','F','F','F'])
]);

// Each row lists the visible row (0..2) for reels 1..5.
const PAYLINES = Object.freeze([
  [0,0,0,0,0], [1,1,1,1,1], [2,2,2,2,2],
  [0,1,2,1,0], [2,1,0,1,2], [0,0,1,2,2], [2,2,1,0,0],
  [1,0,0,0,1], [1,2,2,2,1], [0,1,1,1,0], [2,1,1,1,2],
  [1,0,1,2,1], [1,2,1,0,1], [0,2,1,2,0], [2,0,1,0,2],
  [0,1,2,2,1], [2,1,0,0,1], [1,0,2,0,1], [1,2,0,2,1],
  [0,2,2,1,0]
]);

// Multipliers are stored in tenths to avoid floating-point money arithmetic.
const PAYTABLE_TENTHS = Object.freeze({
  A: Object.freeze({ 3: 35, 4: 140, 5: 525 }),
  B: Object.freeze({ 3: 26, 4: 105, 5: 385 }),
  C: Object.freeze({ 3: 18, 4: 70, 5: 280 }),
  D: Object.freeze({ 3: 18, 4: 52, 5: 210 }),
  E: Object.freeze({ 3: 9, 4: 35, 5: 140 }),
  F: Object.freeze({ 3: 9, 4: 26, 5: 105 }),
  W: Object.freeze({ 3: 88, 4: 350, 5: 1400 })
});
const SCATTER_PAY_TENTHS = Object.freeze({ 3: 9, 4: 53, 5: 350 });
const MAX_PAYOUT_MULTIPLIER_TENTHS = 50000;

function assertBetCredits(value) {
  if (!Number.isSafeInteger(value) ||
      value < ORIGINAL_SLOT_CONFIG.minBetCredits ||
      value > ORIGINAL_SLOT_CONFIG.maxBetCredits ||
      value % ORIGINAL_SLOT_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_SLOT_BET_INVALID');
  }
}

function evaluatePayline(grid, line, lineBetCredits) {
  const symbols = line.map((row, reel) => grid[reel][row]);
  if (symbols[0] === 'S') return { symbol: null, count: 0, payoutCredits: 0 };

  const target = symbols.find(symbol => symbol !== 'W') || 'W';
  if (target === 'S') return { symbol: null, count: 0, payoutCredits: 0 };

  let count = 0;
  for (const symbol of symbols) {
    if (symbol === target || symbol === 'W') count += 1;
    else break;
  }
  if (count < 3) return { symbol: target, count, payoutCredits: 0 };

  const multiplierTenths = PAYTABLE_TENTHS[target]?.[count] || 0;
  return {
    symbol: target,
    count,
    payoutCredits: Math.floor((lineBetCredits * multiplierTenths) / 10)
  };
}

/**
 * Demo-only slot resolution. The browser never supplies symbols or stop positions.
 * No member wallet, ledger, cash balance, or real-money account is read or changed.
 */
export function createOriginalSlotSpin({
  betCredits,
  freeSpin = false,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertBetCredits(betCredits);
  if (typeof freeSpin !== 'boolean') {
    throw new AppError(400, 'Mode free spin tidak valid.', 'ORIGINAL_SLOT_MODE_INVALID');
  }
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator tidak tersedia.', 'ORIGINAL_SLOT_RNG_UNAVAILABLE');
  }

  const grid = REEL_STRIPS.map(strip => {
    const stop = randomIntImpl(0, strip.length);
    if (!Number.isInteger(stop) || stop < 0 || stop >= strip.length) {
      throw new AppError(500, 'Random generator menghasilkan posisi tidak valid.', 'ORIGINAL_SLOT_RNG_INVALID');
    }
    return [0, 1, 2].map(offset => strip[(stop + offset) % strip.length]);
  });

  const lineBetCredits = betCredits / ORIGINAL_SLOT_CONFIG.paylines;
  const lineWins = PAYLINES.map((line, index) => ({
    line: index + 1,
    ...evaluatePayline(grid, line, lineBetCredits)
  })).filter(result => result.payoutCredits > 0);

  const scatterCount = grid.reduce((total, reel) => total + reel.filter(symbol => symbol === 'S').length, 0);
  const scatterMultiplierTenths = SCATTER_PAY_TENTHS[Math.min(scatterCount, 5)] || 0;
  const scatterWinCredits = Math.floor((betCredits * scatterMultiplierTenths) / 10);
  const lineWinCredits = lineWins.reduce((total, result) => total + result.payoutCredits, 0);
  const winCredits = lineWinCredits + scatterWinCredits;
  const maxAllowedWin = Math.floor((betCredits * MAX_PAYOUT_MULTIPLIER_TENTHS) / 10);

  if (!Number.isSafeInteger(winCredits) || winCredits < 0 || winCredits > maxAllowedWin) {
    throw new AppError(500, 'Hasil permainan melewati batas payout demo.', 'ORIGINAL_SLOT_PAYOUT_INVALID');
  }

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_SLOT_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: freeSpin ? 0 : betCredits,
    freeSpin,
    grid,
    lineWins,
    scatterCount,
    scatterWinCredits,
    lineWinCredits,
    winCredits,
    netCredits: winCredits - (freeSpin ? 0 : betCredits),
    freeSpinsAwarded: freeSpin ? 0 : (ORIGINAL_SLOT_CONFIG.freeSpinsByScatters[Math.min(scatterCount, 5)] || 0)
  });
}
