import test from "node:test";
import assert from "node:assert/strict";
import { parseLineToMicros, isValidMarketLine, formatMicrosToLine } from "../src/sportsbook-next/pricing-line-codec.js";

const AH = "SOCCER_ASIAN_HANDICAP_2WAY";
const OU = "SOCCER_TOTALS_2WAY";

test("parses null, number and valid decimal strings exactly", () => {
  assert.equal(parseLineToMicros(null), null);
  assert.equal(parseLineToMicros(2.25), 2_250_000n);
  assert.equal(parseLineToMicros(" 2.2500 "), 2_250_000n);
  assert.equal(parseLineToMicros("-0.25"), -250_000n);
  assert.equal(parseLineToMicros("0"), 0n);
  assert.equal(parseLineToMicros("2.2501"), 2_250_100n);
});

test("rejects invalid strings, unsupported types and floating-point drift", () => {
  for (const value of [undefined, true, {}, "", "abc", "1,25", "1.23456", "1e2", 0.1 + 0.2, NaN, Infinity]) {
    assert.throws(() => parseLineToMicros(value), { name: "TypeError" });
  }
});

test("validates explicit decimal examples and quarter-line grid", () => {
  for (const value of ["2.25", "2.2500", "0.00", "-1.75", "4.00"]) {
    assert.equal(isValidMarketLine(AH, parseLineToMicros(value)), true, "AH " + value);
  }
  assert.equal(isValidMarketLine(OU, parseLineToMicros("20.00")), true);
  assert.equal(isValidMarketLine(OU, parseLineToMicros("-1.75")), true);
  assert.equal(isValidMarketLine(AH, parseLineToMicros("4.25")), false);
  assert.equal(isValidMarketLine(OU, parseLineToMicros("2.2")), false);
  assert.throws(() => parseLineToMicros("abc"), { name: "TypeError" });
  assert.throws(() => parseLineToMicros(""), { name: "TypeError" });
  assert.equal(parseLineToMicros(null), null);
  assert.equal(isValidMarketLine(OU, parseLineToMicros(null)), false);
});

test("validates AH and OU boundaries, negative values and zero", () => {
  for (const value of [-4, -3.75, -0.25, 0, 0.25, 3.75, 4]) {
    assert.equal(isValidMarketLine(AH, parseLineToMicros(value)), true);
  }
  for (const value of [-20, -19.75, -0.25, 0, 0.25, 19.75, 20]) {
    assert.equal(isValidMarketLine(OU, parseLineToMicros(value)), true);
  }
  for (const value of [-4.25, 4.25]) {
    assert.equal(isValidMarketLine(AH, parseLineToMicros(value)), false);
  }
  for (const value of [-20.25, 20.25]) {
    assert.equal(isValidMarketLine(OU, parseLineToMicros(value)), false);
  }
  assert.equal(isValidMarketLine(OU, parseLineToMicros("2.2501")), false);
});

test("formats canonical four-decimal strings", () => {
  assert.equal(formatMicrosToLine(2_250_000n), "2.2500");
  assert.equal(formatMicrosToLine(-250_000n), "-0.2500");
  assert.equal(formatMicrosToLine(0n), "0.0000");
});
