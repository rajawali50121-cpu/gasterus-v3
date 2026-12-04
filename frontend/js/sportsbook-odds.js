const DECIMAL_ODDS_PATTERN = /^(\d+)(?:\.(\d{1,6}))?$/;

/**
 * Parse decimal odds without floating-point arithmetic.
 * Returns odds scaled to six decimal places, or null for malformed input.
 */
export function decimalOddsToMicros(value) {
  const match = DECIMAL_ODDS_PATTERN.exec(String(value));
  if (!match) return null;
  return BigInt(match[1]) * 1_000_000n +
    BigInt((match[2] || "").padEnd(6, "0") || "0");
}
