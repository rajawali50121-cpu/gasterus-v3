import { assert } from '../errors.js';
import { createOriginalCrashRound } from './original-crash-engine.js';

export const ORIGINAL_CRASH_MIN_CASHOUT_BASIS_POINTS = 10100;

/**
 * Service boundary uses basis points (10000 = 1.00x) for the safety check.
 * The existing engine contract remains cashoutX100 (100 = 1.00x).
 */
export function createOriginalCrashDemoRound({ betCredits, cashoutX100 } = {}) {
  assert(Number.isSafeInteger(cashoutX100) &&
    Number.isSafeInteger(cashoutX100 * 100) &&
    cashoutX100 * 100 >= ORIGINAL_CRASH_MIN_CASHOUT_BASIS_POINTS,
  400,
  'Target auto cashout minimum adalah 1,01x.',
  'ORIGINAL_CRASH_CASHOUT_INVALID');
  return createOriginalCrashRound({ betCredits, cashoutX100 });
}
