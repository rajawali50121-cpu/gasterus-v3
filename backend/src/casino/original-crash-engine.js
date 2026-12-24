import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_CRASH_CONFIG = Object.freeze({
  code: 'GASTERUS_CRASH',
  title: 'GASTERUS Crash',
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20,
  minCashoutX100: 101,
  maxCashoutX100: 100000,
  cashoutStepX100: 5,
  instantCrashProbabilityBasisPoints: 300
});

function assertInputs(betCredits, cashoutX100) {
  if (!Number.isSafeInteger(betCredits) ||
      betCredits < ORIGINAL_CRASH_CONFIG.minBetCredits ||
      betCredits > ORIGINAL_CRASH_CONFIG.maxBetCredits ||
      betCredits % ORIGINAL_CRASH_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo Crash harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_CRASH_BET_INVALID');
  }
  if (!Number.isSafeInteger(cashoutX100) ||
      cashoutX100 < ORIGINAL_CRASH_CONFIG.minCashoutX100 ||
      cashoutX100 > ORIGINAL_CRASH_CONFIG.maxCashoutX100 ||
      cashoutX100 % ORIGINAL_CRASH_CONFIG.cashoutStepX100 !== 0) {
    throw new AppError(400, 'Target auto cashout harus 1,01× sampai 1.000× dengan langkah 0,05×.', 'ORIGINAL_CRASH_CASHOUT_INVALID');
  }
}

function resolveCrashPoint(roll) {
  if (!Number.isInteger(roll) || roll < 0 || roll >= 1000000) {
    throw new AppError(500, 'Random generator Crash menghasilkan nilai tidak valid.', 'ORIGINAL_CRASH_RNG_INVALID');
  }
  if (roll < 30000) return 100;
  const adjusted = roll - 30000;
  const denominator = 970000 - adjusted;
  return Math.min(ORIGINAL_CRASH_CONFIG.maxCashoutX100, Math.floor(97000000 / denominator));
}

/**
 * One-shot auto-cashout crash demo. The crash point is resolved server-side.
 * The discrete distribution has approximately 97% expected return for any
 * allowed fixed cashout target; this is not a real-time multiplayer round.
 */
export function createOriginalCrashRound({
  betCredits,
  cashoutX100,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertInputs(betCredits, cashoutX100);
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator Crash tidak tersedia.', 'ORIGINAL_CRASH_RNG_UNAVAILABLE');
  }

  const roll = randomIntImpl(0, 1000000);
  const crashX100 = resolveCrashPoint(roll);
  const didCashOut = crashX100 >= cashoutX100;
  const payoutCredits = didCashOut ? Math.floor((betCredits * cashoutX100) / 100) : 0;
  if (!Number.isSafeInteger(payoutCredits) || payoutCredits < 0) {
    throw new AppError(500, 'Payout Crash tidak valid.', 'ORIGINAL_CRASH_PAYOUT_INVALID');
  }

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_CRASH_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: betCredits,
    cashoutX100,
    crashX100,
    didCashOut,
    outcome: didCashOut ? 'CASHED_OUT' : 'BUST',
    payoutCredits,
    netCredits: payoutCredits - betCredits
  });
}
