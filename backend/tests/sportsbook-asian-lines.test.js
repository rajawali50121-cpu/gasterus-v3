import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  formatAsianLine,
  isAsianLineMarket,
  selectMainAndAlternativeLines
} from "../../frontend/js/sportsbook-asian-lines.js";

test("formats signed Asian quarter lines without losing handicap direction", () => {
  assert.equal(formatAsianLine(-0.25), "-0/0.5");
  assert.equal(formatAsianLine(-0.75), "-0.5/1");
  assert.equal(formatAsianLine(1.25), "+1/1.5");
  assert.equal(formatAsianLine(-1.5), "-1.5");
  assert.equal(formatAsianLine(2), "+2");
  assert.equal(formatAsianLine(2.5, { signed: false }), "2.5");
});

test("returns safe values for missing, invalid, and non-quarter lines", () => {
  assert.equal(formatAsianLine(null), null);
  assert.equal(formatAsianLine(""), null);
  assert.equal(formatAsianLine("not-a-line"), null);
  assert.equal(formatAsianLine(0.3), "0.3");
});

test("recognizes FT and HT handicap/total market IDs", () => {
  for (const id of ["sr:market:16", "sr:market:66"]) {
    assert.equal(isAsianLineMarket({ id }, "handicap"), true);
    assert.equal(isAsianLineMarket({ id }, "total"), false);
  }
  for (const id of ["sr:market:18", "sr:market:68"]) {
    assert.equal(isAsianLineMarket({ id }, "total"), true);
    assert.equal(isAsianLineMarket({ id }, "handicap"), false);
  }
});

test("recognizes category and settlement rule metadata", () => {
  assert.equal(isAsianLineMarket({ id: "custom:1", category: "asian_handicap" }, "handicap"), true);
  assert.equal(isAsianLineMarket({ id: "custom:2", settlementRule: "asian_total" }, "total"), true);
  assert.equal(isAsianLineMarket({ id: "custom:3", marketType: "over_under" }, "total"), true);
  assert.equal(isAsianLineMarket({ id: "custom:4", category: "three_way_handicap" }), false);
});

test("selects the most balanced complete handicap line and preserves original values", () => {
  const mainHome = { type: "home_handicap", line: -0.5, oddsDecimal: 1.99, selectionKey: "home-main" };
  const mainAway = { type: "away_handicap", line: 0.5, oddsDecimal: 2.01, selectionKey: "away-main" };
  const altHome = { type: "home_handicap", line: -1, oddsDecimal: 1.7, selectionKey: "home-alt" };
  const altAway = { type: "away_handicap", line: 1, oddsDecimal: 2.3, selectionKey: "away-alt" };
  const result = selectMainAndAlternativeLines(
    { id: "sr:market:66" },
    { outcomes: [altHome, altAway, mainHome, mainAway] }
  );

  assert.equal(result.mainLine.line, 0.5);
  assert.deepEqual(result.mainLine.outcomes, [mainHome, mainAway]);
  assert.equal(result.alternativeLines.length, 1);
  assert.deepEqual(result.alternativeLines[0].outcomes, [altHome, altAway]);
  assert.equal(mainHome.selectionKey, "home-main");
  assert.equal(mainHome.oddsDecimal, 1.99);
});

test("selects HT total lines and ignores incomplete or invalid pairs", () => {
  const overMain = { type: "over", line: 2.5, oddsDecimal: 2.02, selectionKey: "over" };
  const underMain = { type: "under", line: 2.5, oddsDecimal: 1.98, selectionKey: "under" };
  const incomplete = { type: "over", line: 3, oddsDecimal: 1.8, selectionKey: "incomplete" };
  const invalid = { type: "under", line: 3, oddsDecimal: 1, selectionKey: "invalid" };
  const result = selectMainAndAlternativeLines(
    { id: "sr:market:68" },
    { outcomes: [overMain, underMain, incomplete, invalid] }
  );
  assert.equal(result.mainLine.line, 2.5);
  assert.equal(result.alternativeLines.length, 0);
});

test("ignores outcomes without a line and accepts normalized home/away aliases", () => {
  const result = selectMainAndAlternativeLines({ id: "sr:market:66" }, {
    outcomes: [
      { type: "home", line: null, oddsDecimal: 2 },
      { type: "home", line: -0.25, oddsDecimal: 2 },
      { type: "away", line: 0.25, oddsDecimal: 2 }
    ]
  });
  assert.equal(result.mainLine.line, 0.25);
  assert.equal(result.mainLine.outcomes.length, 2);
});

test("does not classify non-Asian markets as line markets", () => {
  const result = selectMainAndAlternativeLines({ id: "sr:market:1" }, {
    outcomes: [
      { type: "home_handicap", line: -0.5, oddsDecimal: 2 },
      { type: "away_handicap", line: 0.5, oddsDecimal: 2 }
    ]
  });
  assert.deepEqual(result, { mainLine: null, alternativeLines: [] });
});

test("frontend formatting is display-only and keeps provider selection and odds fields", async () => {
  const source = await readFile(new URL("../../frontend/js/sportsbook-v2.js", import.meta.url), "utf8");
  assert.match(source, /formatAsianLine\(outcome\.line/);
  assert.match(source, /providerSelectionKey:outcome\.selectionKey/);
  assert.match(source, /expectedOdds:String\(outcome\.oddsDecimal\)/);
  assert.match(source, /selectMainAndAlternativeLines\(market,book\)/);
});
