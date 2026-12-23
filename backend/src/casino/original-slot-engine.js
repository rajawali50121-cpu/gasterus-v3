import { randomInt } from 'node:crypto';
import { AppError, assert } from '../errors.js';

export const ORIGINAL_SLOT_GAME_CODE = 'GASTERUS_ORIGINAL_SLOT_01';
export const ORIGINAL_SLOT_MODE = 'DEMO';
export const ORIGINAL_SLOT_ROWS = 3;
export const ORIGINAL_SLOT_REELS = 5;
export const ORIGINAL_SLOT_PAYLINES = Object.freeze([
  [1,1,1,1,1], [0,0,0,0,0], [2,2,2,2,2],
  [0,1,2,1,0], [2,1,0,1,2], [0,0,1,2,2], [2,2,1,0,0],
  [1,0,0,0,1], [1,2,2,2,1], [0,1,1,1,0],
  [2,1,1,1,2], [0,1,0,1,0], [2,1,2,1,2],
  [1,0,1,2,1], [1,2,1,0,1], [0,2,1,2,0],
  [2,0,1,0,2], [0,2,0,2,0], [2,0,2,0,2],
  [1,1,0,1,1]
]);

const SYMBOLS = Object.freeze({
  CROWN: 'CROWN',
  TIGER: 'TIGER',
  LOTUS: 'LOTUS',
  GEM: 'GEM',
  ORB: 'ORB',
  WILD: 'WILD',
  SCATTER: 'SCATTER'
});

const REEL_STRIPS = Object.freeze([
  ['ORB','GEM','LOTUS','TIGER','ORB','CROWN','GEM','LOTUS','ORB','WILD','TIGER','GEM','ORB','LOTUS','SCATTER','GEM','TIGER','ORB','CROWN','LOTUS','GEM','ORB','TIGER','LOTUS','GEM','WILD','ORB','CROWN','GEM','LOTUS'],
  ['GEM','ORB','TIGER','LOTUS','GEM','CROWN','ORB','LOTUS','SCATTER','GEM','TIGER','ORB','LOTUS','GEM','WILD','ORB','TIGER','CROWN','GEM','ORB','LOTUS','TIGER','GEM','ORB','CROWN','LOTUS','GEM','ORB','TIGER','WILD'],
  ['LOTUS','GEM','ORB','TIGER','CROWN','LOTUS','ORB','GEM','TIGER','SCATTER','ORB','LOTUS','GEM','WILD','TIGER','ORB','CROWN','GEM','LOTUS','ORB','TIGER','GEM','LOTUS','ORB','CROWN','GEM','WILD','TIGER','ORB','LOTUS'],
  ['ORB','TIGER','GEM','LOTUS','ORB','CROWN','GEM','TIGER','LOTUS','ORB','WILD','GEM','SCATTER','ORB','LOTUS','TIGER','GEM','ORB','CROWN','LOTUS','GEM','ORB','TIGER','LOTUS','WILD','GEM','ORB','TIGER','CROWN','LOTUS'],
  ['TIGER','ORB','LOTUS','GEM','CROWN','ORB','TIGER','GEM','LOTUS','WILD','ORB','GEM','TIGER','SCATTER','LOTUS','ORB','CROWN','GEM','TIGER','ORB','LOTUS','GEM','WILD','ORB','TIGER','CROWN','LOTUS','GEM','ORB','TIGER']
]);

const PAYTABLE = Object.freeze({
  CROWN: Object.freeze({ 3: 12, 4: 36, 5: 148 }),
  TIGER: Object.freeze({ 3: 10, 4: 25, 5: 88 }),
  LOTUS: Object.freeze({ 3: 8, 4: 20, 5: 64 }),
  GEM: Object.freeze({ 3: 5, 4: 15, 5: 44 }),
  ORB: Object.freeze({ 3: 3, 4: 10, 5: 29 }),
  WILD: Object.freeze({ 3: 25, 4: 74, 5: 246 })
});

const SCATTER_MULTIPLIER = Object.freeze({ 3: 5, 4: 24, 5: 123 });

function validateBetPerLine(value) {
  assert(Number.isSafeInteger(value) && value >= 1 && value <= 10000,
    400, 'Taruhan demo per garis harus berupa bilangan bulat 1–10000.', 'CASINO_SLOT_BET_INVALID');
  const total = value * ORIGINAL_SLOT_PAYLINES.length;
  assert(Number.isSafeInteger(total), 400, 'Nominal taruhan demo di luar batas.', 'CASINO_SLOT_BET_INVALID');
  return total;
}

export function settleOriginalSlotGrid(grid, betPerLine) {
  const totalBet = validateBetPerLine(betPerLine);
  assert(Array.isArray(grid) && grid.length === ORIGINAL_SLOT_ROWS &&
    grid.every(row => Array.isArray(row) && row.length === ORIGINAL_SLOT_REELS),
  400, 'Grid slot tidak valid.', 'CASINO_SLOT_GRID_INVALID');

  for (const row of grid) {
    for (const symbol of row) {
      assert(Object.hasOwn(SYMBOLS, symbol), 400, 'Simbol slot tidak dikenal.', 'CASINO_SLOT_SYMBOL_INVALID');
    }
  }

  const lineWins = [];
  let linePayout = 0;
  for (let lineIndex = 0; lineIndex < ORIGINAL_SLOT_PAYLINES.length; lineIndex += 1) {
    const line = ORIGINAL_SLOT_PAYLINES[lineIndex];
    const symbols = line.map((rowIndex, reelIndex) => grid[rowIndex][reelIndex]);
    const firstNonWild = symbols.find(symbol => symbol !== SYMBOLS.WILD && symbol !== SYMBOLS.SCATTER);
    const target = firstNonWild || SYMBOLS.WILD;
    let count = 0;
    for (const symbol of symbols) {
      if (symbol === target || symbol === SYMBOLS.WILD) count += 1;
      else break;
    }
    const multiplier = PAYTABLE[target]?.[count] || 0;
    if (multiplier > 0) {
      const payout = betPerLine * multiplier;
      assert(Number.isSafeInteger(payout), 400, 'Payout demo di luar batas.', 'CASINO_SLOT_PAYOUT_INVALID');
      linePayout += payout;
      lineWins.push({ line: lineIndex + 1, symbol: target, count, multiplier, payout, cells: line.map((row, reel) => ({ row, reel })) });
    }
  }

  const scatterCount = grid.flat().filter(symbol => symbol === SYMBOLS.SCATTER).length;
  const scatterMultiplier = SCATTER_MULTIPLIER[Math.min(scatterCount, 5)] || 0;
  const scatterPayout = totalBet * scatterMultiplier;
  const payout = linePayout + scatterPayout;
  assert(Number.isSafeInteger(payout), 400, 'Total payout demo di luar batas.', 'CASINO_SLOT_PAYOUT_INVALID');

  return {
    totalBet,
    payout,
    net: payout - totalBet,
    linePayout,
    scatterPayout,
    scatterCount,
    lineWins
  };
}

export function spinOriginalSlot({ betPerLine, randomIndex = randomInt } = {}) {
  const totalBet = validateBetPerLine(betPerLine);
  assert(typeof randomIndex === 'function', 500, 'Sumber RNG tidak valid.', 'CASINO_SLOT_RNG_INVALID');

  const stops = REEL_STRIPS.map(strip => {
    const stop = randomIndex(strip.length);
    assert(Number.isInteger(stop) && stop >= 0 && stop < strip.length,
      500, 'Sumber RNG menghasilkan indeks tidak valid.', 'CASINO_SLOT_RNG_INVALID');
    return stop;
  });

  const grid = Array.from({ length: ORIGINAL_SLOT_ROWS }, (_, rowIndex) =>
    REEL_STRIPS.map((strip, reelIndex) => strip[(stops[reelIndex] + rowIndex) % strip.length])
  );
  const settlement = settleOriginalSlotGrid(grid, betPerLine);

  return {
    gameCode: ORIGINAL_SLOT_GAME_CODE,
    mode: ORIGINAL_SLOT_MODE,
    rows: ORIGINAL_SLOT_ROWS,
    reels: ORIGINAL_SLOT_REELS,
    paylines: ORIGINAL_SLOT_PAYLINES.length,
    betPerLine,
    totalBet,
    grid,
    stops,
    ...settlement
  };
}

export const originalSlotRules = Object.freeze({
  gameCode: ORIGINAL_SLOT_GAME_CODE,
  mode: ORIGINAL_SLOT_MODE,
  rows: ORIGINAL_SLOT_ROWS,
  reels: ORIGINAL_SLOT_REELS,
  paylines: ORIGINAL_SLOT_PAYLINES.length,
  minimumBetPerLine: 1,
  maximumBetPerLine: 10000,
  symbols: Object.keys(SYMBOLS),
  paytable: PAYTABLE,
  scatterMultiplier: SCATTER_MULTIPLIER,
  realMoneyEnabled: false,
  rtpStatus: 'NOT_CERTIFIED'
});
