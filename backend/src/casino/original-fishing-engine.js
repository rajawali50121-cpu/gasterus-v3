import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_FISHING_CONFIG = Object.freeze({
  code: 'GASTERUS_FISHING',
  title: 'GASTERUS Fishing',
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20
});

const FISH_TIERS = Object.freeze([
  Object.freeze({ key: 'COMMON', name: 'Ikan Karang', threshold: 6000, hitChanceBasisPoints: 6500, multiplierX100: 120 }),
  Object.freeze({ key: 'RARE', name: 'Ikan Mutiara', threshold: 8500, hitChanceBasisPoints: 4000, multiplierX100: 250 }),
  Object.freeze({ key: 'EPIC', name: 'Ikan Naga', threshold: 9700, hitChanceBasisPoints: 2000, multiplierX100: 800 }),
  Object.freeze({ key: 'LEGENDARY', name: 'Ikan Emas', threshold: 10000, hitChanceBasisPoints: 800, multiplierX100: 2500 })
]);

function assertBetCredits(value) {
  if (!Number.isSafeInteger(value) ||
      value < ORIGINAL_FISHING_CONFIG.minBetCredits ||
      value > ORIGINAL_FISHING_CONFIG.maxBetCredits ||
      value % ORIGINAL_FISHING_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo Fishing harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_FISHING_BET_INVALID');
  }
}

function fishForRoll(roll) {
  return FISH_TIERS.find(tier => roll < tier.threshold) || null;
}

/**
 * One-shot demo fishing shot. Fish tier and hit are resolved server-side.
 * The 97% theoretical return is a probability-weighted expectation only.
 * This demo has no member wallet, persistent fish field, or cash value.
 */
export function createOriginalFishingShot({
  betCredits,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertBetCredits(betCredits);
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator Fishing tidak tersedia.', 'ORIGINAL_FISHING_RNG_UNAVAILABLE');
  }

  const fishRoll = randomIntImpl(0, 10000);
  const hitRoll = randomIntImpl(0, 10000);
  if (!Number.isInteger(fishRoll) || fishRoll < 0 || fishRoll >= 10000 ||
      !Number.isInteger(hitRoll) || hitRoll < 0 || hitRoll >= 10000) {
    throw new AppError(500, 'Random generator Fishing menghasilkan nilai tidak valid.', 'ORIGINAL_FISHING_RNG_INVALID');
  }

  const fish = fishForRoll(fishRoll);
  if (!fish) throw new AppError(500, 'Tier ikan tidak dapat ditentukan.', 'ORIGINAL_FISHING_TIER_INVALID');
  const hit = hitRoll < fish.hitChanceBasisPoints;
  const payoutCredits = hit ? Math.floor((betCredits * fish.multiplierX100) / 100) : 0;
  if (!Number.isSafeInteger(payoutCredits) || payoutCredits < 0) {
    throw new AppError(500, 'Payout Fishing tidak valid.', 'ORIGINAL_FISHING_PAYOUT_INVALID');
  }

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_FISHING_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: betCredits,
    fishTier: fish.key,
    fishName: fish.name,
    hit,
    hitChanceBasisPoints: fish.hitChanceBasisPoints,
    multiplierX100: hit ? fish.multiplierX100 : 0,
    payoutCredits,
    netCredits: payoutCredits - betCredits
  });
}
