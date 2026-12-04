import test from "node:test";
import assert from "node:assert/strict";
import { decimalOddsToMicros } from "../../frontend/js/sportsbook-odds.js";

test("decimal odds preview parser handles ordinary decimal prices", () => {
  assert.equal(decimalOddsToMicros("1.90"), 1_900_000n);
  assert.equal(decimalOddsToMicros("2.00"), 2_000_000n);
  assert.equal(decimalOddsToMicros("1.9"), 1_900_000n);
  assert.equal(decimalOddsToMicros("2"), 2_000_000n);
  assert.equal(decimalOddsToMicros("1.123456"), 1_123_456n);
});

test("decimal odds preview parser rejects malformed or over-precision prices", () => {
  for (const value of ["", "abc", "1,90", "1.1234567", "1.", ".90", " 1.90"]) {
    assert.equal(decimalOddsToMicros(value), null, `Expected ${JSON.stringify(value)} to be rejected`);
  }
});
