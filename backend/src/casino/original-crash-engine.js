import { randomInt } from 'node:crypto';
import { assert } from '../errors.js';

export const ORIGINAL_CRASH_GAME_CODE = 'GASTERUS_ORIGINAL_CRASH_01';
export const ORIGINAL_CRASH_MODE = 'DEMO';
export const CRASH_BASIS_POINTS = 10000;
export const CRASH_MAX_MULTIPLIER_BP = 100000;

function validateBet(value) {
  assert(Number.isSafeInteger(value) && value >= 1 && value <= 10000,
    400, 'Taruhan demo harus berupa bilangan bulat 1–10000.', 'CASINO_CRASH_BET_INVALID');
  return value;
}

function validateTarget(value) {
  assert(Number.isSafeInteger(value) && value >= 101 && value <= CRASH_MAX_MULTIPLIER_BP,
    400, 'Target cashout harus 1.01x–10.00x.', 'CASINO_CRASH_TARGET_INVALID');
  return value;
}

export function crashPointFromRandomIndex(index) {
  assert(Number.isInteger(index) && index >= 0 && index < 1_000_000,
    500, 'Sumber RNG menghasilkan indeks tidak valid.', 'CASINO_CRASH_RNG_INVALID');
  // Discrete 1% house-edge-style demo curve, capped at 10.00x.
  // This is a game prototype, not a certified RTP or provably-fair scheme.
  const raw = Math.floor((9900 * 1_000_000) / (1_000_000 - index));
  return Math.min(CRASH_MAX_MULTIPLIER_BP, Math.max(CRASH_BASIS_POINTS, raw));
}

export function playOriginalCrash({ bet, targetMultiplierBp, randomIndex = randomInt } = {}) {
  validateBet(bet);
  validateTarget(targetMultiplierBp);
  assert(typeof randomIndex === 'function', 500, 'Sumber RNG tidak valid.', 'CASINO_CRASH_RNG_INVALID');
  const index = randomIndex(1_000_000);
  const crashMultiplierBp = crashPointFromRandomIndex(index);
  const cashedOut = crashMultiplierBp >= targetMultiplierBp;
  const payout = cashedOut ? Math.floor((bet * targetMultiplierBp) / CRASH_BASIS_POINTS) : 0;
  assert(Number.isSafeInteger(payout), 400, 'Payout demo di luar batas.', 'CASINO_CRASH_PAYOUT_INVALID');
  return {
    gameCode: ORIGINAL_CRASH_GAME_CODE,
    mode: ORIGINAL_CRASH_MODE,
    bet,
    targetMultiplierBp,
    crashMultiplierBp,
    cashedOut,
    payout,
    net: payout - bet
  };
}

export const originalCrashRules = Object.freeze({
  gameCode: ORIGINAL_CRASH_GAME_CODE,
  mode: ORIGINAL_CRASH_MODE,
  minimumBet: 1,
  maximumBet: 10000,
  minimumTargetMultiplierBp: 101,
  maximumTargetMultiplierBp: CRASH_MAX_MULTIPLIER_BP,
  realMoneyEnabled: false,
  rtpStatus: 'NOT_CERTIFIED'
});
