import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isRemoved, normalizeEventMarkets } from "../src/sportsbook-next/normalize.js";
import { summarizeMarketIds, summarizeMarketNames } from "../src/sportsbook-next/sportradar-client.js";

const realFixtureUrl = new URL("./fixtures/sportradar/daily-sport-event-markets.sample.json", import.meta.url);
let realFixture = null;
try {
  realFixture = JSON.parse(await readFile(realFixtureUrl, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

function countFields(value, predicate, result = []) {
  if (Array.isArray(value)) {
    for (const item of value) countFields(item, predicate, result);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (predicate(key, child)) result.push(child);
      countFields(child, predicate, result);
    }
  }
  return result;
}

test("real Sportradar fixture matches the inspected Prematch v2 response contract", { skip: !realFixture }, () => {
  const response = realFixture.response;
  assert.deepEqual(Object.keys(response).sort(), ["generated_at", "sport_schedule_sport_event_markets"]);
  assert.equal(Number.isFinite(Date.parse(response.generated_at)), true);
  assert.equal(response.sport_schedule_sport_event_markets.length, 15);

  const markets = countFields(response, key => key === "is_live");
  assert.equal(markets.length, 77);
  assert.deepEqual(new Set(markets), new Set([false]));

  for (const field of ["live", "replaced_by", "resume_time"]) {
    assert.equal(countFields(response, key => key === field).length, 0, `${field} was not present in the inspected fixture`);
  }
});

test("isRemoved accepts boolean and string true only", () => {
  for (const value of [true, "true", "TRUE", " True "]) assert.equal(isRemoved(value), true);
  for (const value of [false, "false", undefined, null, 1, 0, "1"]) assert.equal(isRemoved(value), false);
});

test("normalizer excludes removed books and outcomes with string or boolean flags", () => {
  const normalized = normalizeEventMarkets({
    sport_event: { id: "sr:sport_event:1", start_time: "2099-01-01T00:00:00Z" },
    markets: [{ id: "sr:market:1", books: [
      { id: "sr:book:1", removed: "TRUE", outcomes: [{ odds_decimal: "2.0" }] },
      { id: "sr:book:2", removed: false, outcomes: [
        { id: "sr:outcome:1", removed: "true", odds_decimal: "2.0" },
        { id: "sr:outcome:2", removed: false, odds_decimal: "2.1" }
      ] }
    ] }]
  });
  assert.equal(normalized.markets[0].books.length, 1);
  assert.equal(normalized.markets[0].books[0].outcomes.length, 1);
  assert.equal(normalized.markets[0].books[0].outcomes[0].oddsDecimal, 2.1);
});



test("Prematch normalizer preserves removed market state and removes duplicate active selections", () => {
  const normalized = normalizeEventMarkets({
    sport_event: { id: "sr:sport_event:2", start_time: "2099-01-01T00:00:00Z" },
    markets: [
      { id: "sr:market:2", name: "removed-market", removed: true, books: [
        { id: "sr:book:2", outcomes: [{ id: "outcome-removed-market", type: "home", odds_decimal: "2.10" }] }
      ] },
      { id: "sr:market:3", name: "1X2", books: [
        { id: "sr:book:3", outcomes: [
          { id: "same-selection", type: "home", odds_decimal: "2.10" },
          { id: "same-selection", type: "home", odds_decimal: "2.20" },
          { id: "different-selection", type: "away", odds_decimal: "2.30" }
        ] }
      ] }
    ]
  });
  assert.equal(normalized.markets[0].removed, true);
  assert.equal(normalized.markets[1].removed, false);
  assert.deepEqual(
    normalized.markets[1].books[0].outcomes.map(outcome => outcome.id),
    ["same-selection", "different-selection"]
  );
});

test("provider diagnostics count nested Soccer HT market IDs without logging odds or bookmaker data", () => {
  const counts = summarizeMarketIds({
    sport_schedule_sport_event_markets: [
      { sport_event_markets: { markets: [
        { id: "sr:market:60", books: [{ id: "sr:book:1", outcomes: [{ id: "sr:outcome:1" }] }] },
        { id: "sr:market:66", books: [] },
        { id: "sr:market:68", books: [] },
        { id: "sr:market:1", books: [] }
      ] } }
    ]
  });
  assert.deepEqual(counts, {
    "sr:market:1": 1,
    "sr:market:60": 1,
    "sr:market:66": 1,
    "sr:market:68": 1
  });
});

test("provider diagnostics report exact HT market names without logging odds or bookmaker data", () => {
  const counts = summarizeMarketNames({
    sport_schedule_sport_event_markets: [
      { sport_event_markets: { markets: [
        { id: "sr:market:60", name: "1st half - 1x2", books: [{ name: "Book A", outcomes: [{ odds_decimal: "2.10" }] }] },
        { id: "sr:market:66", name: "1st half - handicap", books: [] },
        { id: "sr:market:68", name: "1st half - total", books: [] }
      ] } }
    ]
  });
  assert.deepEqual(counts, {
    "sr:market:60|1st half - 1x2": 1,
    "sr:market:66|1st half - handicap": 1,
    "sr:market:68|1st half - total": 1
  });
});

test("primary sportsbook panels use canonical GASTERUS market codes, not provider market IDs", async () => {
  const source = await readFile(new URL("../../frontend/js/sportsbook-v2.js", import.meta.url), "utf8");
  assert.match(source, /market\??\.marketCode/);
  assert.match(source, /SOCCER_1X2_3WAY/);
  assert.match(source, /SOCCER_ASIAN_HANDICAP_2WAY/);
  assert.match(source, /SOCCER_TOTALS_2WAY/);
  assert.match(source, /market\??\.periodCode/);
  assert.doesNotMatch(source, /sr:market:|oddscomparison-regular-v1|providerProduct/);
});


test("provider market identity preserves distinct specifier lines without changing unqualified keys", () => {
  const normalized = normalizeEventMarkets({
    sport_event: { id: "sr:sport_event:specifiers", start_time: "2099-01-01T00:00:00Z" },
    markets: [
      { id: "sr:market:16", name: "Handicap", specifiers: { hcp: "-0.5" }, books: [] },
      { id: "sr:market:16", name: "Handicap", specifiers: { hcp: "-1.0" }, books: [] },
      { id: "sr:market:18", name: "Total", specifiers: "total=2.5", books: [] },
      { id: "sr:market:1", name: "1X2", books: [] }
    ]
  });
  assert.equal(new Set(normalized.markets.map(market => market.key)).size, 4);
  assert.ok(normalized.markets.some(market => market.key === "sr:market:16|Handicap|hcp=-0.5"));
  assert.ok(normalized.markets.some(market => market.key === "sr:market:16|Handicap|hcp=-1.0"));
  assert.ok(normalized.markets.some(market => market.key === "sr:market:18|Total|total=2.5"));
  assert.ok(normalized.markets.some(market => market.key === "sr:market:1|1X2"));
});
