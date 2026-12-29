import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_ROULETTE_CONFIG = Object.freeze({
  code: 'GASTERUS_ROULETTE',
  title: 'GASTERUS Roulette',
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20
});

const RED_NUMBERS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const BET_MULTIPLIER_X100 = Object.freeze({
  STRAIGHT: 3600,
  RED: 200, BLACK: 200, ODD: 200, EVEN: 200, LOW: 200, HIGH: 200,
  DOZEN1: 300, DOZEN2: 300, DOZEN3: 300,
  COLUMN1: 300, COLUMN2: 300, COLUMN3: 300
});

function assertBet(betCredits) {
  if (!Number.isSafeInteger(betCredits) ||
      betCredits < ORIGINAL_ROULETTE_CONFIG.minBetCredits ||
      betCredits > ORIGINAL_ROULETTE_CONFIG.maxBetCredits ||
      betCredits % ORIGINAL_ROULETTE_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo Roulette harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_ROULETTE_BET_INVALID');
  }
}

function assertBetSelection(betType, selection) {
  if (!Object.hasOwn(BET_MULTIPLIER_X100, betType)) {
    throw new AppError(400, 'Jenis taruhan Roulette tidak valid.', 'ORIGINAL_ROULETTE_BET_TYPE_INVALID');
  }
  if (betType === 'STRAIGHT' && (!Number.isInteger(selection) || selection < 0 || selection > 36)) {
    throw new AppError(400, 'Pilih angka Roulette dari 0 sampai 36.', 'ORIGINAL_ROULETTE_SELECTION_INVALID');
  }
}

export function rouletteColor(number) {
  if (!Number.isInteger(number) || number < 0 || number > 36) return 'INVALID';
  if (number === 0) return 'GREEN';
  return RED_NUMBERS.has(number) ? 'RED' : 'BLACK';
}

export function rouletteBetWins(number, betType, selection) {
  const color = rouletteColor(number);
  switch (betType) {
    case 'STRAIGHT': return number === selection;
    case 'RED': return color === 'RED';
    case 'BLACK': return color === 'BLACK';
    case 'ODD': return number !== 0 && number % 2 === 1;
    case 'EVEN': return number !== 0 && number % 2 === 0;
    case 'LOW': return number >= 1 && number <= 18;
    case 'HIGH': return number >= 19 && number <= 36;
    case 'DOZEN1': return number >= 1 && number <= 12;
    case 'DOZEN2': return number >= 13 && number <= 24;
    case 'DOZEN3': return number >= 25 && number <= 36;
    case 'COLUMN1': return number !== 0 && number % 3 === 1;
    case 'COLUMN2': return number !== 0 && number % 3 === 2;
    case 'COLUMN3': return number !== 0 && number % 3 === 0;
    default: return false;
  }
}

export function createOriginalRouletteSpin({
  betCredits,
  betType,
  selection = null,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertBet(betCredits);
  const type = String(betType || '').toUpperCase();
  assertBetSelection(type, selection);
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator Roulette tidak tersedia.', 'ORIGINAL_ROULETTE_RNG_UNAVAILABLE');
  }

  const number = randomIntImpl(0, 37);
  if (!Number.isInteger(number) || number < 0 || number > 36) {
    throw new AppError(500, 'Random generator Roulette menghasilkan angka tidak valid.', 'ORIGINAL_ROULETTE_RNG_INVALID');
  }
  const color = rouletteColor(number);
  const won = rouletteBetWins(number, type, selection);
  const multiplierX100 = won ? BET_MULTIPLIER_X100[type] : 0;
  const payoutCredits = won ? Math.floor((betCredits * multiplierX100) / 100) : 0;
  if (!Number.isSafeInteger(payoutCredits) || payoutCredits < 0) {
    throw new AppError(500, 'Payout Roulette tidak valid.', 'ORIGINAL_ROULETTE_PAYOUT_INVALID');
  }

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_ROULETTE_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: betCredits,
    betType: type,
    selection: type === 'STRAIGHT' ? selection : null,
    number,
    color,
    won,
    multiplierX100,
    payoutCredits,
    netCredits: payoutCredits - betCredits
  });
}
