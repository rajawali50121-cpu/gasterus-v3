import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_PLINKO_CONFIG = Object.freeze({
  code: 'GASTERUS_PLINKO',
  title: 'GASTERUS Plinko',
  rows: 12,
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20
});

// Multipliers are x100. With twelve independent, uniform left/right steps,
// the symmetric bucket distribution returns 96.328125% in exact expectation
// for the allowed 20-credit bet increments.
export const PLINKO_MULTIPLIERS_X100 = Object.freeze([
  1200, 500, 250, 150, 100, 80, 60, 80, 100, 150, 250, 500, 1200
]);

function assertBetCredits(value) {
  if (!Number.isSafeInteger(value) ||
      value < ORIGINAL_PLINKO_CONFIG.minBetCredits ||
      value > ORIGINAL_PLINKO_CONFIG.maxBetCredits ||
      value % ORIGINAL_PLINKO_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo Plinko harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_PLINKO_BET_INVALID');
  }
}

export function createOriginalPlinkoDrop({
  betCredits,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertBetCredits(betCredits);
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator Plinko tidak tersedia.', 'ORIGINAL_PLINKO_RNG_UNAVAILABLE');
  }

  const path = [];
  let bucket = 0;
  for (let row = 0; row < ORIGINAL_PLINKO_CONFIG.rows; row += 1) {
    const direction = randomIntImpl(0, 2);
    if (direction !== 0 && direction !== 1) {
      throw new AppError(500, 'Random generator Plinko menghasilkan arah tidak valid.', 'ORIGINAL_PLINKO_RNG_INVALID');
    }
    path.push(direction === 0 ? 'L' : 'R');
    bucket += direction;
  }

  const multiplierX100 = PLINKO_MULTIPLIERS_X100[bucket];
  const payoutCredits = Math.floor((betCredits * multiplierX100) / 100);
  if (!Number.isSafeInteger(payoutCredits) || payoutCredits < 0) {
    throw new AppError(500, 'Payout Plinko tidak valid.', 'ORIGINAL_PLINKO_PAYOUT_INVALID');
  }

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_PLINKO_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: betCredits,
    path,
    bucket,
    multiplierX100,
    payoutCredits,
    netCredits: payoutCredits - betCredits
  });
}
