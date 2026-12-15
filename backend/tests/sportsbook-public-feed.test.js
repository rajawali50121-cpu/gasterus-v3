import test from "node:test";
import assert from "node:assert/strict";
import { readPublicSportsbookSnapshot } from "../src/sportsbook-next/public-feed.js";

const now = Date.parse("2026-11-25T06:00:00.000Z");
const regularHorizonDates = Array.from({length:4},(_,offset)=>
  new Date(now+offset*24*60*60*1000).toISOString().slice(0,10));
const validSnapshot = {
  schemaVersion: 1,
  fetchedAt: new Date(now - 60_000).toISOString(),
  complete: true,
  quotaLimited: false,
  budgetLimited: false,
  truncated: false,
  errors: [],
  marketFeeds: [{ sportId: "sr:sport:1", date: "2026-11-25", maxResults: 1, pages: 1, returned: 1, complete: true, cached: false, fetchedAt: new Date(now - 60_000).toISOString() }],
  events: [{
    id: "sr:sport_event:123",
    sportId: "sr:sport:1",
    marketFeedDate: "2026-11-25",
    marketSnapshotAt: new Date(now - 60_000).toISOString(),
    scheduled: "2026-11-25T10:00:00.000Z",
    status: "not_started",
    startTimeConfirmed: true,
    replacedBy: null,
    home: "Home",
    away: "Away",
    markets: [{
      id: "sr:market:1",
      name: "1X2",
      live: false,
      books: [{ id: "book-1", outcomes: [{ name: "Home", oddsDecimal: 1.95 }] }]
    }]
  }]
};

function redisWith(value) {
  const calls = [];
  return {
    calls,
    get: async key => { calls.push(["get", key]); return value == null ? null : JSON.stringify(value); },
    set: async () => { throw new Error("public feed must never write Redis"); }
  };
}

test("public feed returns a fresh complete snapshot with odds from Redis only", async () => {
  const redis = redisWith(validSnapshot);
  const result = await readPublicSportsbookSnapshot({ redis, now, loadMappings: async () => ({ rows: [] }) });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].oddsDecimal, 1.95);
  assert.equal(result.ageMs, 60_000);
  assert.deepEqual(redis.calls, [["get", "sportsbook:next:snapshot:v1"]]);
});

test("public feed rejects a missing snapshot", async () => {
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(null), now }),
    error => error.code === "SPORTSBOOK_FEED_UNAVAILABLE" && error.status === 503
  );
});

test("public feed rejects an expired snapshot", async () => {
  const stale = { ...validSnapshot, fetchedAt: new Date(now - 5 * 60 * 60 * 1000 - 1).toISOString() };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(stale), now }),
    error => error.code === "SPORTSBOOK_FEED_STALE" && error.status === 503
  );
});

test("public feed rejects incomplete or quota-limited snapshots", async () => {
  for (const patch of [{ complete: false }, { quotaLimited: true }, { budgetLimited: true }, { truncated: true }, { errors: ["provider error"] }]) {
    await assert.rejects(
      readPublicSportsbookSnapshot({ redis: redisWith({ ...validSnapshot, ...patch }), now }),
      error => error.code === "SPORTSBOOK_FEED_INCOMPLETE" && error.status === 503
    );
  }
});

test("public feed excludes events and markets without valid prematch odds", async () => {
  const snapshot = {
    ...validSnapshot,
    events: [
      { ...validSnapshot.events[0], markets: [{ live: false, books: [{ outcomes: [{ oddsDecimal: 1 }] }] }] },
      { ...validSnapshot.events[0], id: "sr:sport_event:456", markets: [{ live: true, books: [{ outcomes: [{ oddsDecimal: 2.2 }] }] }] }
    ]
  };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(snapshot), now }),
    error => error.code === "SPORTSBOOK_ODDS_UNAVAILABLE" && error.status === 503
  );
});

test("public feed excludes removed markets and deduplicates identical provider selections", async () => {
  const market = {
    ...validSnapshot.events[0].markets[0],
    removed: false,
    books: [{
      id: "book-duplicate-test",
      outcomes: [
        { id: "same-selection", type: "HOME", selectionKey: "same-selection|", oddsDecimal: 2.10 },
        { id: "same-selection", type: "HOME", selectionKey: "same-selection|", oddsDecimal: 2.20 },
        { id: "other-selection", type: "AWAY", selectionKey: "other-selection|", oddsDecimal: 2.30 }
      ]
    }]
  };
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith({ ...validSnapshot, events: [{
      ...validSnapshot.events[0], markets: [market]
    }] }),
    now, loadMappings: async () => ({ rows: [] })
  });
  assert.deepEqual(
    result.events[0].markets[0].books[0].outcomes.map(outcome => outcome.id),
    ["same-selection", "other-selection"]
  );
  assert.equal(result.outcomeCount, 2);

  await assert.rejects(
    readPublicSportsbookSnapshot({
      redis: redisWith({ ...validSnapshot, events: [{
        ...validSnapshot.events[0],
        markets: [{ ...market, removed: true }]
      }] }),
      now, loadMappings: async () => ({ rows: [] })
    }),
    error => error.code === "SPORTSBOOK_ODDS_UNAVAILABLE"
  );
});

test("public feed hides events after kick-off and rejects invalid schedules", async () => {
  const started = {
    ...validSnapshot,
    events: [{
      ...validSnapshot.events[0],
      status: "started",
      scheduled: "2026-11-25T05:59:59.000Z"
    }]
  };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(started), now }),
    error => error.code === "SPORTSBOOK_ODDS_UNAVAILABLE" && error.status === 503
  );
  const invalid = {
    ...validSnapshot,
    events: [{ ...validSnapshot.events[0], scheduled: "invalid-time" }]
  };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(invalid), now }),
    error => error.code === "SPORTSBOOK_ODDS_UNAVAILABLE" && error.status === 503
  );
});

test("future but unconfirmed or replaced events remain display-only", async () => {
  for (const patch of [
    { startTimeConfirmed: false },
    { replacedBy: "sr:sport_event:999" }
  ]) {
    const result = await readPublicSportsbookSnapshot({
      redis: redisWith({
        ...validSnapshot,
        events: [{ ...validSnapshot.events[0], ...patch }]
      }),
      now,
      loadMappings: async () => ({
        rows: [{
          sport_id: "sr:sport:1",
          provider_market_id: "sr:market:1",
          provider_market_name: "1X2",
          period_code: "FT",
          specifiers: "",
          outcomes: { HOME: "HOME" },
          market_code: "SOCCER_1X2_3WAY",
          settlement_rule: "SOCCER_1X2_3WAY"
        }]
      })
    });
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].markets[0].bettable, false);
    assert.equal(result.betAcceptanceEnabled, false);
  }
});

test("public feed reports Redis read failures without attempting provider calls", async () => {
  const calls = [];
  const redis = { get: async key => { calls.push(key); throw new Error("redis unavailable"); } };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis, now, loadMappings: async () => ({ rows: [] }) }),
    error => error.code === "SPORTSBOOK_CACHE_UNAVAILABLE" && error.status === 503
  );
  assert.deepEqual(calls, ["sportsbook:next:snapshot:v1"]);
});

test("public feed marks only an exact verified full-time 1X2 mapping as bettable", async () => {
  const snapshot = {
    ...validSnapshot,
    events: [{
      ...validSnapshot.events[0],
      sportId: "sr:sport:1",
      markets: [{
        ...validSnapshot.events[0].markets[0],
        key: "sr:market:1|1X2",
        specifiers: null,
        books: [{
          id: "book-1",
          outcomes: [{
            id: "outcome-home", type: "HOME", name: "Home",
            selectionKey: "outcome-home|", oddsDecimal: 1.95
          }]
        }]
      }]
    }]
  };
  const rows = [{
    sport_id: "sr:sport:1",
    provider_market_id: "sr:market:1",
    provider_market_name: "1X2",
    period_code: "FT",
    specifiers: "",
    outcomes: { HOME: "HOME" },
    market_code: "SOCCER_1X2_3WAY",
    settlement_rule: "SOCCER_1X2_3WAY"
  }];
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(snapshot), now,
    loadMappings: async () => ({ rows })
  });
  assert.equal(result.events[0].markets[0].bettable, true);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, true);
  assert.equal(result.bettingMappingsAvailable, true);
  assert.equal(result.betAcceptanceEnabled, true);
});

test("public feed exposes verified Asian Handicap and Totals mappings only", async () => {
  const snapshot = {
    ...validSnapshot,
    events: [{
      ...validSnapshot.events[0],
      sportId: "sr:sport:1",
      markets: [
        {
          id: "sr:market:16", name: "handicap", key: "sr:market:16|handicap",
          specifiers: null, live: false,
          books: [{ id: "book-1", outcomes: [
            { id: "sr:outcome:ah-home", type: "home", name: "Home",
              selectionKey: "sr:outcome:ah-home|-0.25", line: "-0.25", oddsDecimal: 1.95 },
            { id: "sr:outcome:ah-away", type: "away", name: "Away",
              selectionKey: "sr:outcome:ah-away|0.25", line: "0.25", oddsDecimal: 1.95 }
          ]}]
        },
        {
          id: "sr:market:18", name: "total", key: "sr:market:18|total",
          specifiers: null, live: false,
          books: [{ id: "book-1", outcomes: [
            { id: "sr:outcome:over", type: "over", name: "Over",
              selectionKey: "sr:outcome:over|2.25", line: "2.25", oddsDecimal: 1.90 },
            { id: "sr:outcome:under", type: "under", name: "Under",
              selectionKey: "sr:outcome:under|2.25", line: "2.25", oddsDecimal: 1.90 }
          ]}]
        }
      ]
    }]
  };
  const rows = [
    {
      sport_id: "sr:sport:1", period_code: "FT",
      provider_market_id: "sr:market:16", provider_market_name: "handicap",
      specifiers: "", outcomes: { HOME: "HOME_HANDICAP", AWAY: "AWAY_HANDICAP" },
      market_code: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlement_rule: "SOCCER_ASIAN_HANDICAP_2WAY"
    },
    {
      sport_id: "sr:sport:1", period_code: "FT",
      provider_market_id: "sr:market:18", provider_market_name: "total",
      specifiers: "", outcomes: { OVER: "OVER", UNDER: "UNDER" },
      market_code: "SOCCER_TOTALS_2WAY",
      settlement_rule: "SOCCER_TOTALS_2WAY"
    }
  ];
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(snapshot), now,
    loadMappings: async () => ({ rows })
  });
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, true);
  assert.equal(result.events[0].markets[1].books[0].outcomes[0].bettable, true);
  assert.equal(result.betAcceptanceEnabled, true);
});


test("public feed refuses OC Core-derived Soccer HT v2 mappings", async () => {
  const htSnapshot = {
    ...validSnapshot,
    events: [{
      ...validSnapshot.events[0],
      sportId: "sr:sport:1",
      markets: [
        {
          id: "sr:market:60", name: "1st half - 1x2",
          key: "sr:market:60|1st half - 1x2", specifiers: null, live: false,
          books: [{ id: "book-1", outcomes: [
            { id: "home-ht", type: "HOME", name: "Home", selectionKey: "home-ht|", oddsDecimal: 2.1 }
          ] }]
        },
        {
          id: "sr:market:66", name: "1st half - handicap",
          key: "sr:market:66|1st half - handicap", specifiers: null, live: false,
          books: [{ id: "book-1", outcomes: [
            { id: "home-ah-ht", type: "HOME_HANDICAP", name: "Home -0.25", line: "-0.25", selectionKey: "home-ah-ht|-0.25", oddsDecimal: 1.95 },
            { id: "away-ah-ht", type: "AWAY_HANDICAP", name: "Away +0.25", line: "0.25", selectionKey: "away-ah-ht|0.25", oddsDecimal: 1.95 }
          ] }]
        },
        {
          id: "sr:market:68", name: "1st half - total",
          key: "sr:market:68|1st half - total", specifiers: null, live: false,
          books: [{ id: "book-1", outcomes: [
            { id: "over-ht", type: "OVER", name: "Over 2.5", line: "2.5", selectionKey: "over-ht|2.5", oddsDecimal: 1.9 },
            { id: "under-ht", type: "UNDER", name: "Under 2.5", line: "2.5", selectionKey: "under-ht|2.5", oddsDecimal: 1.9 }
          ] }]
        }
      ]
    }]
  };
  const rows = [
    {
      sport_id: "sr:sport:1", provider_market_id: "sr:market:60",
      provider_market_name: "1st half 1x2", period_code: "HT", specifiers: "",
      outcomes: { HOME: "HOME", DRAW: "DRAW", AWAY: "AWAY" },
      market_code: "SOCCER_1X2_3WAY", settlement_rule: "SOCCER_1X2_3WAY"
    },
    {
      sport_id: "sr:sport:1", provider_market_id: "sr:market:66",
      provider_market_name: "1st half handicap", period_code: "HT", specifiers: "",
      outcomes: { HOME_HANDICAP: "HOME_HANDICAP", AWAY_HANDICAP: "AWAY_HANDICAP" },
      market_code: "SOCCER_ASIAN_HANDICAP_2WAY", settlement_rule: "SOCCER_ASIAN_HANDICAP_2WAY"
    },
    {
      sport_id: "sr:sport:1", provider_market_id: "sr:market:68",
      provider_market_name: "1st half total", period_code: "HT", specifiers: "",
      outcomes: { OVER: "OVER", UNDER: "UNDER" },
      market_code: "SOCCER_TOTALS_2WAY", settlement_rule: "SOCCER_TOTALS_2WAY"
    }
  ];
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(htSnapshot), now,
    loadMappings: async () => ({ rows })
  });
  assert.deepEqual(result.events[0].markets.map(market => market.periodCode), [null, null, null]);
  assert.ok(result.events[0].markets.every(market => market.bettable === false));
  assert.ok(result.events[0].markets.every(market =>
    market.books.every(book => book.outcomes.every(outcome => outcome.bettable === false))
  ));
  assert.equal(result.betAcceptanceEnabled, false);

  const wrongIdentitySnapshot = {
    ...htSnapshot,
    events: [{
      ...htSnapshot.events[0],
      markets: htSnapshot.events[0].markets.map(market =>
        market.id === "sr:market:60" ? { ...market, name: "1st half - total" } : market
      )
    }]
  };
  const wrongIdentity = await readPublicSportsbookSnapshot({
    redis: redisWith(wrongIdentitySnapshot), now,
    loadMappings: async () => ({ rows })
  });
  assert.equal(wrongIdentity.events[0].markets[0].bettable, false);
  assert.equal(wrongIdentity.events[0].markets[0].books[0].outcomes[0].bettable, false);
});


test("ambiguous or absent mapping leaves all odds display-only", async () => {
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(validSnapshot), now,
    loadMappings: async () => ({ rows: [] })
  });
  assert.equal(result.events[0].markets[0].bettable, false);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, false);
  assert.equal(result.betAcceptanceEnabled, false);
});

test("public feed keeps ambiguous prematch status display-only and excludes confirmed live markets", async () => {
  for (const live of [undefined, null, "false", "true", 0]) {
    const market = { ...validSnapshot.events[0].markets[0] };
    if (live === undefined) delete market.live;
    else market.live = live;
    const result = await readPublicSportsbookSnapshot({
      redis: redisWith({ ...validSnapshot, events: [{ ...validSnapshot.events[0], markets: [market] }] }),
      now, loadMappings: async () => ({ rows: [] })
    });
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].markets[0].bettable, false);
    assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, false);
  }
  const liveSnapshot = {
    ...validSnapshot,
    events: [{ ...validSnapshot.events[0], markets: [{ ...validSnapshot.events[0].markets[0], live: true }] }]
  };
  await assert.rejects(
    readPublicSportsbookSnapshot({ redis: redisWith(liveSnapshot), now, loadMappings: async () => ({ rows: [] }) }),
    error => error.code === "SPORTSBOOK_ODDS_UNAVAILABLE"
  );
});

test("public feed excludes removed bookmakers and outcomes and recomputes active counts", async () => {
  const market = { ...validSnapshot.events[0].markets[0], books: [
    { id: "active", removed: false, outcomes: [{ type: "home", oddsDecimal: 2.1 }] },
    { id: "removed-bool", removed: true, outcomes: [{ type: "home", oddsDecimal: 3.1 }] },
    { id: "removed-string", removed: "true", outcomes: [{ type: "home", oddsDecimal: 4.1 }] },
    { id: "active-with-removed-outcome", removed: false, outcomes: [
      { type: "home", oddsDecimal: 1.9, removed: false },
      { type: "away", oddsDecimal: 2.4, removed: true }
    ]}
  ] };
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith({ ...validSnapshot, events: [{ ...validSnapshot.events[0], markets: [market] }] }),
    now, loadMappings: async () => ({ rows: [] })
  });
  assert.deepEqual(result.events[0].markets[0].books.map(book => book.id), ["active", "active-with-removed-outcome"]);
  assert.equal(result.outcomeCount, 2);
  assert.equal(result.marketCount, 1);
  assert.equal(result.eventCount, 1);
  assert.equal("removedOutcomes" in result.events[0].markets[0].books[1], false);
});

test("public feed keeps cached odds selectable through the 210-minute worker cadence", async () => {
  const cachedAt = new Date(now - 210 * 60 * 1000).toISOString();
  const cachedEvent = { ...validSnapshot.events[0], marketSnapshotAt: cachedAt,
    markets: [{
      ...validSnapshot.events[0].markets[0],
      marketSnapshotAt: cachedAt,
      books: validSnapshot.events[0].markets[0].books.map(book => ({
        ...book,
        outcomes: book.outcomes.map(outcome => ({ ...outcome, type: "HOME" }))
      }))
    }] };
  const cachedSnapshot = {
    ...validSnapshot,
    marketFeeds: [{ ...validSnapshot.marketFeeds[0], fetchedAt: cachedAt }],
    events: [cachedEvent]
  };
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(cachedSnapshot),
    now, loadMappings: async () => ({ rows: [{
      sport_id: "sr:sport:1", provider_market_id: "sr:market:1",
      provider_market_name: "1X2", period_code: "FT", specifiers: "",
      outcomes: { HOME: "HOME" }, market_code: "SOCCER_1X2_3WAY",
      settlement_rule: "SOCCER_1X2_3WAY"
    }] })
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].oddsDecimal, 1.95);
  assert.equal(result.events[0].markets[0].freshForBetting, true);
  assert.equal(result.events[0].markets[0].bettable, true);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, true);
  assert.equal(result.betAcceptanceEnabled, true);
});

test("public feed keeps cached odds display-only after the 240-minute freshness window", async () => {
  const staleAt = new Date(now - (241 * 60 * 1000)).toISOString();
  const staleEvent = { ...validSnapshot.events[0], marketSnapshotAt: staleAt,
    markets: [{ ...validSnapshot.events[0].markets[0], marketSnapshotAt: staleAt }] };
  const staleSnapshot = {
    ...validSnapshot,
    marketFeeds: [{ ...validSnapshot.marketFeeds[0], fetchedAt: staleAt }],
    events: [staleEvent]
  };
  const result = await readPublicSportsbookSnapshot({
    redis: redisWith(staleSnapshot),
    now, loadMappings: async () => ({ rows: [{
      sport_id: "sr:sport:1", provider_market_id: "sr:market:1",
      provider_market_name: "1X2", period_code: "FT", specifiers: "",
      outcomes: { HOME: "HOME" }, market_code: "SOCCER_1X2_3WAY",
      settlement_rule: "SOCCER_1X2_3WAY"
    }] })
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].oddsDecimal, 1.95);
  assert.equal(result.events[0].markets[0].freshForBetting, false);
  assert.equal(result.events[0].markets[0].bettable, false);
  assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, false);
  assert.equal(result.betAcceptanceEnabled, false);
});

test("public feed follows the daily refresh cadence for future-date Prematch caches", async () => {
  const futureDate = new Date(now + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const mappingRows = [{
    sport_id: "sr:sport:1", provider_market_id: "sr:market:1",
    provider_market_name: "1X2", period_code: "FT", specifiers: "",
    outcomes: { HOME: "HOME" }, market_code: "SOCCER_1X2_3WAY",
    settlement_rule: "SOCCER_1X2_3WAY"
  }];

  for (const scenario of [
    { ageMs: 6 * 60 * 60 * 1000 + 32 * 60 * 1000, expected: true },
    { ageMs: 24 * 60 * 60 * 1000 + 31 * 60 * 1000, expected: false }
  ]) {
    const cachedAt = new Date(now - scenario.ageMs).toISOString();
    const event = {
      ...validSnapshot.events[0],
      marketFeedDate: futureDate,
      scheduled: `${futureDate}T10:00:00.000Z`,
      marketSnapshotAt: cachedAt,
      markets: [{
        ...validSnapshot.events[0].markets[0],
        marketSnapshotAt: cachedAt,
        books: validSnapshot.events[0].markets[0].books.map(book => ({
          ...book,
          outcomes: book.outcomes.map(outcome => ({ ...outcome, type: "HOME" }))
        }))
      }]
    };
    const snapshot = {
      ...validSnapshot,
      marketFeeds: [{
        ...validSnapshot.marketFeeds[0],
        date: futureDate,
        fetchedAt: cachedAt
      }],
      events: [event]
    };
    const result = await readPublicSportsbookSnapshot({
      redis: redisWith(snapshot),
      now,
      loadMappings: async () => ({ rows: mappingRows })
    });
    assert.equal(result.events[0].markets[0].freshForBetting, scenario.expected);
    assert.equal(result.events[0].markets[0].books[0].outcomes[0].bettable, scenario.expected);
  }
});

test("public feed rejects malformed feed pagination metadata", async () => {
  await assert.rejects(
    readPublicSportsbookSnapshot({
      redis: redisWith({ ...validSnapshot, marketFeeds: [{ ...validSnapshot.marketFeeds[0], pages: 0 }] }),
      now
    }),
    error => error.code === "SPORTSBOOK_FEED_INCOMPLETE"
  );
});


test("Regular v1 HT merges by canonical SR event ID and is bettable only with a healthy worker and verified source mapping", async () => {
  const generatedAt = new Date(now - 15_000).toISOString();
  const regularEvent = {
    id: "sr:sport_event:123",
    sportId: "sr:sport:1",
    competition: "League",
    competitionId: "sr:tournament:league-1",
    scheduled: "2026-11-25T10:00:00.000Z",
    status: "not_started",
    startTimeConfirmed: true,
    replacedBy: null,
    home: "Home",
    away: "Away",
    marketFeedDate: "2026-11-25",
    marketSnapshotAt: new Date(now - 15_000).toISOString(),
    providerProduct: "oddscomparison-regular-v1",
    markets: [{
      id: "102",
      key: "regular-v1:102|1x2_half_time",
      name: "1x2_half_time",
      providerProduct: "oddscomparison-regular-v1",
      periodCode: "HT",
      providerMarketId: "102",
      providerTimestampRequired: true,
      providerGeneratedAt: generatedAt,
      live: false,
      specifiers: "",
      marketSnapshotAt: new Date(now - 15_000).toISOString(),
      books: [{
        id: "sr:book:6",
        name: "Book",
        outcomes: [
          { id:"3", fieldId:"3", type:"home", selectionKey:"field:3|home", oddsDecimal:2.95, removed:false },
          { id:"4", fieldId:"4", type:"draw", selectionKey:"field:4|draw", oddsDecimal:2.14, removed:false },
          { id:"5", fieldId:"5", type:"away", selectionKey:"field:5|away", oddsDecimal:3.5, removed:false }
        ]
      }]
    }]
  };
  const regularSnapshot = {
    provider:"sportradar-odds-comparison-regular-v1",
    sportId:"sr:sport:1",
    complete:true,
    fetchedAt:new Date(now-15_000).toISOString(),
    dates:regularHorizonDates,
    pendingDates:[],
    events:[regularEvent]
  };
  const healthyStatus = {
    healthy:true, complete:true,
    completedAt:new Date(now-10_000).toISOString()
  };
  const calls=[];
  const redis={
    get:async key=>{
      calls.push(key);
      if(key==="sportsbook:next:snapshot:v1") return JSON.stringify(validSnapshot);
      if(key==="sportsbook:regular-v1:ht-snapshot:v1") return JSON.stringify(regularSnapshot);
      if(key==="sportsbook:regular-v1:status:v1") return JSON.stringify(healthyStatus);
      return null;
    },
    set:async()=>{throw new Error("public feed must never write Redis");}
  };
  const mappingRows=[{
    provider_product:"oddscomparison-regular-v1",
    sport_id:"sr:sport:1",
    provider_market_id:"102",
    provider_market_name:"1x2_half_time",
    period_code:"HT",
    specifiers:"",
    outcomes:{HOME:"HOME",DRAW:"DRAW",AWAY:"AWAY"},
    market_code:"SOCCER_1X2_3WAY",
    settlement_rule:"SOCCER_1X2_3WAY"
  }];
  const result=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows:mappingRows})
  });
  assert.equal(result.events.length,1);
  assert.deepEqual(result.events[0].markets.map(market=>market.providerProduct||"oddscomparison-prematch-v2"),
    ["oddscomparison-prematch-v2","oddscomparison-regular-v1"]);
  const ht=result.events[0].markets.find(market=>market.providerProduct==="oddscomparison-regular-v1");
  assert.equal(ht.periodCode,"HT");
  assert.equal(ht.bettable,true);
  assert.equal(ht.books[0].outcomes[0].bettable,true);
  assert.equal(result.events[0].id,"sr:sport_event:123");
  assert.ok(calls.includes("sportsbook:regular-v1:status:v1"));
});

test("Regular v1 requires a complete horizon and publishes unmatched HT-only events", async () => {
  const generatedAt=new Date(now-15_000).toISOString();
  const regularEvent={
    id:"sr:sport_event:999",sportId:"sr:sport:1",
    home:"HT Home",away:"HT Away",competition:"HT League",
    scheduled:"2026-11-25T10:00:00.000Z",status:"not_started",
    startTimeConfirmed:true,replacedBy:null,marketSnapshotAt:generatedAt,
    markets:[{
      id:"102",key:"regular-v1:102|1x2_half_time",name:"1x2_half_time",
      providerProduct:"oddscomparison-regular-v1",periodCode:"HT",
      providerGeneratedAt:generatedAt,providerTimestampRequired:true,live:false,
      marketSnapshotAt:generatedAt,specifiers:"",
      books:[{id:"sr:book:6",outcomes:[
        {id:"3",fieldId:"3",type:"home",selectionKey:"field:3|home",oddsDecimal:2.95},
        {id:"4",fieldId:"4",type:"draw",selectionKey:"field:4|draw",oddsDecimal:2.14},
        {id:"5",fieldId:"5",type:"away",selectionKey:"field:5|away",oddsDecimal:3.5}
      ]}]
    }]
  };
  const regularSnapshot={
    sportId:"sr:sport:1",complete:true,fetchedAt:generatedAt,
    dates:regularHorizonDates.slice(0,3),pendingDates:[regularHorizonDates[3]],
    events:[regularEvent]
  };
  const redis={
    get:async key=>{
      if(key==="sportsbook:next:snapshot:v1")return JSON.stringify(validSnapshot);
      if(key==="sportsbook:regular-v1:ht-snapshot:v1")return JSON.stringify(regularSnapshot);
      if(key==="sportsbook:regular-v1:status:v1")return JSON.stringify({
        healthy:true,complete:true,completedAt:generatedAt
      });
      return null;
    },
    set:async()=>{throw new Error("public feed must never write Redis");}
  };
  const result=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows:[]})
  });
  assert.equal(result.events.length,1);
  assert.ok(result.events[0].markets.every(market=>
    market.providerProduct!=="oddscomparison-regular-v1"
  ));

  regularSnapshot.dates=regularHorizonDates;
  regularSnapshot.pendingDates=[];
  const unmatched=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows:[]})
  });
  assert.deepEqual(unmatched.events.map(event=>event.id),["sr:sport_event:123","sr:sport_event:999"]);
  const standaloneHtEvent=unmatched.events[1];
  assert.equal(standaloneHtEvent.home,"HT Home");
  assert.equal(standaloneHtEvent.away,"HT Away");
  assert.equal(standaloneHtEvent.competition,"HT League");
  assert.equal(standaloneHtEvent.markets.length,1);
  assert.equal(standaloneHtEvent.markets[0].providerProduct,"oddscomparison-regular-v1");
  assert.equal(standaloneHtEvent.markets[0].periodCode,"HT");
  assert.equal(standaloneHtEvent.markets[0].bettable,false);

  regularEvent.id="sr:sport_event:123";
  regularEvent.scheduled="2026-11-25T10:01:00.000Z";
  const changedKickoff=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows:[]})
  });
  assert.ok(changedKickoff.events[0].markets.every(market=>
    market.providerProduct!=="oddscomparison-regular-v1"
  ));
});

test("Regular v1 HT remains display-only when worker heartbeat is missing or stale", async () => {
  const generatedAt=new Date(now-15_000).toISOString();
  const regularSnapshot={
    sportId:"sr:sport:1",complete:true,fetchedAt:new Date(now-15_000).toISOString(),
    dates:regularHorizonDates,pendingDates:[],
    events:[{
      id:"sr:sport_event:123",sportId:"sr:sport:1",
      scheduled:"2026-11-25T10:00:00.000Z",status:"not_started",
      startTimeConfirmed:true,replacedBy:null,marketSnapshotAt:new Date(now-15_000).toISOString(),
      markets:[{
        id:"102",key:"regular-v1:102|1x2_half_time",name:"1x2_half_time",
        providerProduct:"oddscomparison-regular-v1",periodCode:"HT",
        providerGeneratedAt:generatedAt,providerTimestampRequired:true,live:false,
        marketSnapshotAt:new Date(now-15_000).toISOString(),specifiers:"",
        books:[{id:"sr:book:6",outcomes:[
          {id:"3",fieldId:"3",type:"home",selectionKey:"field:3|home",oddsDecimal:2.95},
          {id:"4",fieldId:"4",type:"draw",selectionKey:"field:4|draw",oddsDecimal:2.14},
          {id:"5",fieldId:"5",type:"away",selectionKey:"field:5|away",oddsDecimal:3.5}
        ]}]
      }]
    }]
  };
  const redis={
    get:async key=>{
      if(key==="sportsbook:next:snapshot:v1")return JSON.stringify(validSnapshot);
      if(key==="sportsbook:regular-v1:ht-snapshot:v1")return JSON.stringify(regularSnapshot);
      if(key==="sportsbook:regular-v1:status:v1")return JSON.stringify({
        healthy:true,complete:true,completedAt:new Date(now-79*60*60*1000).toISOString()
      });
      return null;
    },
    set:async()=>{throw new Error("public feed must never write Redis");}
  };
  const rows=[{
    provider_product:"oddscomparison-regular-v1",sport_id:"sr:sport:1",
    provider_market_id:"102",provider_market_name:"1x2_half_time",
    period_code:"HT",specifiers:"",
    outcomes:{HOME:"HOME",DRAW:"DRAW",AWAY:"AWAY"},
    market_code:"SOCCER_1X2_3WAY",settlement_rule:"SOCCER_1X2_3WAY"
  }];
  const result=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows})
  });
  const ht=result.events[0].markets.find(market=>market.providerProduct==="oddscomparison-regular-v1");
  assert.ok(ht);
  assert.equal(ht.freshForBetting,true);
  assert.equal(ht.bettable,false);
  assert.equal(ht.books[0].outcomes[0].bettable,false);
});

test("Regular v1 HT requires a real provider timestamp even when the feed worker is healthy", async () => {
  const regularSnapshot={
    sportId:"sr:sport:1",complete:true,fetchedAt:new Date(now-15_000).toISOString(),
    dates:regularHorizonDates,pendingDates:[],
    events:[{
      id:"sr:sport_event:123",sportId:"sr:sport:1",
      scheduled:"2026-11-25T10:00:00.000Z",status:"not_started",
      startTimeConfirmed:true,replacedBy:null,marketSnapshotAt:new Date(now-15_000).toISOString(),
      markets:[{
        id:"102",key:"regular-v1:102|1x2_half_time",name:"1x2_half_time",
        providerProduct:"oddscomparison-regular-v1",periodCode:"HT",
        providerGeneratedAt:null,providerTimestampRequired:true,live:false,
        marketSnapshotAt:new Date(now-15_000).toISOString(),specifiers:"",
        books:[{id:"sr:book:6",outcomes:[
          {id:"3",fieldId:"3",type:"home",selectionKey:"field:3|home",oddsDecimal:2.95},
          {id:"4",fieldId:"4",type:"draw",selectionKey:"field:4|draw",oddsDecimal:2.14},
          {id:"5",fieldId:"5",type:"away",selectionKey:"field:5|away",oddsDecimal:3.5}
        ]}]
      }]
    }]
  };
  const redis={
    get:async key=>{
      if(key==="sportsbook:next:snapshot:v1")return JSON.stringify(validSnapshot);
      if(key==="sportsbook:regular-v1:ht-snapshot:v1")return JSON.stringify(regularSnapshot);
      if(key==="sportsbook:regular-v1:status:v1")return JSON.stringify({
        healthy:true,complete:true,completedAt:new Date(now-10_000).toISOString()
      });
      return null;
    },
    set:async()=>{throw new Error("public feed must never write Redis");}
  };
  const rows=[{
    provider_product:"oddscomparison-regular-v1",sport_id:"sr:sport:1",
    provider_market_id:"102",provider_market_name:"1x2_half_time",
    period_code:"HT",specifiers:"",
    outcomes:{HOME:"HOME",DRAW:"DRAW",AWAY:"AWAY"},
    market_code:"SOCCER_1X2_3WAY",settlement_rule:"SOCCER_1X2_3WAY"
  }];
  const result=await readPublicSportsbookSnapshot({
    redis,now,regularV1Enabled:true,loadMappings:async()=>({rows})
  });
  const ht=result.events[0].markets.find(market=>market.providerProduct==="oddscomparison-regular-v1");
  assert.equal(ht.freshForBetting,false);
  assert.equal(ht.bettable,false);
});
