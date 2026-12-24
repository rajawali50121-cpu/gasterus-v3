import { assert } from '../errors.js';
import { createOriginalCrashRound } from './original-crash-engine.js';

export const ORIGINAL_CRASH_MIN_CASHOUT_BASIS_POINTS = 10100;

/**
 * Service boundary uses basis points (10000 = 1.00x) for the safety check.
 * The existing engine contract remains cashoutX100 (100 = 1.00x).
 */
export function assertOriginalCrashCashoutBasisPoints(cashoutBasisPoints) {
  assert(Number.isSafeInteger(cashoutBasisPoints) &&
    cashoutBasisPoints >= ORIGINAL_CRASH_MIN_CASHOUT_BASIS_POINTS &&
    cashoutBasisPoints <= 10000000,
  400,
  'Target auto cashout minimum adalah 1,01x.',
  'ORIGINAL_CRASH_CASHOUT_INVALID');
}

export function createOriginalCrashDemoRound({ betCredits, cashoutX100 } = {}) {
  assert(Number.isSafeInteger(cashoutX100) && Number.isSafeInteger(cashoutX100 * 100),
    400, 'Target auto cashout tidak valid.', 'ORIGINAL_CRASH_CASHOUT_INVALID');
  assertOriginalCrashCashoutBasisPoints(cashoutX100 * 100);
  return createOriginalCrashRound({ betCredits, cashoutX100 });
}
