import test from "node:test";
import assert from "node:assert/strict";
import { loadSoccerV4Config } from "../src/sportsbook-next/soccer-v4-config.js";
import { SoccerV4Client, parseSoccerCacheTtlMs, getSoccerNextPageStart, parseSoccerGeneratedAt } from "../src/sportsbook-next/soccer-v4-client.js";
import { normalizeSoccerV4TimelineItems, normalizeSoccerV4TimelineEventMetadata, normalizeSoccerV4LiveStatus, classifySoccerV4TimelineIncident, classifySoccerV4MatchSituation } from "../src/sportsbook-next/soccer-v4-timeline.js";
import { normalizeSoccerV4FixtureItem, normalizeSoccerV4EventStatus, isSoccerV4InPlayStatus } from "../src/sportsbook-next/soccer-v4-fixture-normalize.js";
import { __soccerQuota, getSoccerV4QuotaUsage, nextSoccerPollDelayMs, canRunRoutineSoccerSync, simulateSoccerV4Quota30Days } from "../src/sportsbook-next/soccer-v4-quota.js";
import { buildSoccerResultCandidateGroups, selectOldestDueSoccerResultDate } from "../src/sportsbook-next/results-repository.js";
import { normalizeSoccerResult, normalizeSoccerResults, normalizeSportEventId } from "../src/sportsbook-next/results.js";
import { selectDueSoccerFixtureDate, listPartialSoccerFixtureDates } from "../src/sportsbook-next/soccer-v4-fixture-scheduler.js";
import { calculateSoccerFairMarkets, selectMainSoccerMarkets } from "../src/sportsbook-next/internal-soccer-model.js";
import { validateHistoricalImportPlan, validateHistoricalSeasonRecords } from "../src/sportsbook-next/historical-import-plan.js";

test("Soccer v4 fixture and timeline explicitly expose in-play state without regressing stale lifecycle",()=>{
  const base={
    sport_event:{
      id:"sr:sport_event:99881",start_time:"2026-12-29T12:00:00Z",
      start_time_confirmed:true,date_confirmed:true,
      competitors:[
        {id:"sr:competitor:1",name:"Home FC",qualifier:"home"},
        {id:"sr:competitor:2",name:"Away FC",qualifier:"away"}
      ]
    }
  };
  const pre=normalizeSoccerV4FixtureItem({...base,sport_event_status:{status:"not_started"}});
  const live=normalizeSoccerV4FixtureItem({...base,sport_event_status:{status:"started"}});
  const ended=normalizeSoccerV4FixtureItem({...base,sport_event_status:{status:"ended"}});
  assert.equal(pre.isInPlay,false);
  assert.equal(pre.payload.isInPlay,false);
  assert.equal(live.isInPlay,true);
  assert.equal(live.payload.isInPlay,true);
  assert.equal(ended.isInPlay,false);
  assert.equal(isSoccerV4InPlayStatus("suspended"),true);
  assert.equal(isSoccerV4InPlayStatus("interrupted"),true);
  assert.equal(isSoccerV4InPlayStatus("closed"),false);

  const liveStatus=normalizeSoccerV4LiveStatus({
    status:"started",match_status:"first_half",home_normaltime_score:1,away_normaltime_score:0,
    clock:{played:"23:00"},period_scores:[{type:"regular_period",home_score:1,away_score:0}],
    match_situation:{status:"dangerous"}
  },"2026-12-29T12:23:00Z");
  assert.equal(liveStatus.isInPlay,true);
  assert.equal(liveStatus.periodScores.length,1);
  assert.equal(liveStatus.clock.played,"23:00");
  assert.equal(normalizeSoccerV4LiveStatus({status:"ended"}).isInPlay,false);
});

test("Soccer v4 status mapper preserves every documented lifecycle state", () => {
  const cases = [
    ["not_started","not_started"],
    ["started","started"],
    ["live","started"],
    ["postponed","postponed"],
    ["suspended","suspended"],
    ["delayed","delayed"],
    ["interrupted","interrupted"],
    ["cancelled","cancelled"],
    ["ended","ended"],
    ["closed","closed"],
    ["abandoned","abandoned"]
  ];
  for (const [provider, canonical] of cases) {
    assert.equal(normalizeSoccerV4EventStatus(provider), canonical, provider);
  }
  assert.equal(normalizeSoccerV4EventStatus("unexpected_provider_state"), null);
  assert.equal(normalizeSoccerV4EventStatus(undefined), null);
  assert.equal(normalizeSoccerV4EventStatus(undefined,{fallback:"not_started"}), "not_started");
});

test("Unknown Soccer v4 event status remains unknown instead of becoming pre-match",()=>{
  const fixture=normalizeSoccerV4FixtureItem({
    sport_event:{
      id:"sr:sport_event:99901",
      start_time:"2026-12-29T12:00:00Z",
      competitors:[
        {id:"sr:competitor:11",name:"Home FC",qualifier:"home"},
        {id:"sr:competitor:12",name:"Away FC",qualifier:"away"}
      ]
    },
    sport_event_status:{status:"future_provider_state"}
  });
  assert.equal(fixture.eventStatus,"unknown");
  assert.equal(normalizeSoccerV4EventStatus("future_provider_state"),null);
});

test("Soccer v4 fixture mapper uses documented kickoff flags and season competition identity", () => {
  const base = {
    sport_event: {
      id: "sr:match:44001",
      start_time: "2026-12-29T12:00:00Z",
      sport_event_context: {
        sport: { id: "sr:sport:1" },
        competition: { id: "sr:competition:17", name: "Premier League" }
      },
      competitors: [
        { id: "sr:competitor:1", name: "Home FC", qualifier: "home" },
        { id: "sr:competitor:2", name: "Away FC", qualifier: "away" }
      ],
      start_time_confirmed: true,
      date_confirmed: true
    }
  };
  const confirmed = normalizeSoccerV4FixtureItem(base);
  assert.equal(confirmed.eventId, "sr:sport_event:44001");
  assert.equal(confirmed.startTimeConfirmed, true);
  assert.equal(confirmed.dateConfirmed, true);
  assert.equal(confirmed.payload.startTimeConfirmed, true);
  assert.equal(confirmed.payload.dateConfirmed, true);
  assert.equal("replacedBy" in confirmed.payload,false);
  const replaced=normalizeSoccerV4FixtureItem({
    sport_event:{...base.sport_event,replaced_by:"sr:sport_event:44002"}
  });
  assert.equal(replaced.payload.replacedBy,"sr:sport_event:44002");
  assert.equal(confirmed.homeName, "Home FC");
  assert.equal(confirmed.awayName, "Away FC");

  const unconfirmed = normalizeSoccerV4FixtureItem({
    sport_event: {
      ...base.sport_event,
      start_time_confirmed: false,
      date_confirmed: false
    }
  });
  assert.equal(unconfirmed.startTimeConfirmed, false);
  assert.equal(unconfirmed.dateConfirmed, false);
  assert.equal(unconfirmed.payload.startTimeConfirmed, false);

  const unknownFixture=normalizeSoccerV4FixtureItem({
    ...base,sport_event_status:{status:"future_provider_state"}
  });
  assert.equal(unknownFixture.eventStatus,"unknown");

  const seasonContext = normalizeSoccerV4FixtureItem({
    sport_event: {
      ...base.sport_event,
      sport_event_context: { season: { id:"sr:season:123", name:"Premier League 26/27", competition_id:"sr:competition:17" } }
    }
  });
  assert.equal(seasonContext.competitionId,"sr:competition:17");
  assert.equal(seasonContext.competitionName,"Premier League 26/27");
});

test("fixture and timeline quota guard never crosses the protected results floor", () => {
  assert.equal(canRunRoutineSoccerSync({ bootstrapped: true, routineRemaining: 1 }), true);
  assert.equal(canRunRoutineSoccerSync({ bootstrapped: true, routineRemaining: 0 }), false);
  assert.equal(canRunRoutineSoccerSync({ bootstrapped: false, routineRemaining: 100 }), false);
  assert.equal(canRunRoutineSoccerSync({ bootstrapped: true, routineRemaining: 2 }, 3), false);
});

test("30-day quota simulation accounts for baseline, results, fixture pages and timelines", () => {
  const simulation = simulateSoccerV4Quota30Days({
    quotaLimit: 800, safetyFloor: 200, baselineCalls: 291,
    dailyResultCalls: 21, dailyFixtureCalls: 3, dailyTimelineCalls: 3
  });
  assert.equal(simulation.daily.length, 30);
  assert.equal(simulation.days, 30);
  assert.ok(simulation.usedCalls <= 800);
  assert.ok(simulation.fixtureCallsServed + simulation.timelineCallsServed <= 309,
    "routine traffic must remain above the 200-call results reserve");
  assert.ok(simulation.routineCallsBlocked > 0);
  assert.ok(simulation.resultCallsBlocked > 0,
    "observed result demand also exceeds the remaining 30-day budget");
  assert.ok(simulation.daily.every(day => day.routineCallsBlocked === 0 || day.routineRemaining === 0));

  // Continuous-operation projection: two result pages/hour, four schedule
  // pages/day and twelve live timeline calls/day for the full rolling window.
  const continuous = simulateSoccerV4Quota30Days({
    quotaLimit: 800, safetyFloor: 200, baselineCalls: 291,
    dailyResultCalls: 48, dailyFixtureCalls: 4, dailyTimelineCalls: 12
  });
  assert.ok(continuous.usedCalls <= 800);
  assert.ok(continuous.resultCallsBlocked > 0);
  assert.ok(continuous.routineCallsBlocked > 0);
  assert.ok(continuous.fixtureCallsServed + continuous.timelineCallsServed <= 309);
  assert.ok(continuous.timelineCallsServed >= continuous.fixtureCallsServed,
    "simulation must preserve timeline-before-fixture cycle order");
});

test("Soccer v4 Daily Summaries alone use the protected critical quota purpose", async () => {
  const purposes = [];
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key", requestTimeoutMs: 1000
  }, {
    requireQuota: false,
    cycleId: "quota-purpose-test",
    beforeRequest: async (_signal, request) => { purposes.push(request.purpose); return null; },
    fetchImpl: async url => new Response(JSON.stringify(
      String(url).includes("timelines") ? { sport_event_timelines: [] } : { summaries: [] }
    ), { status: 200, headers: { "content-type": "application/json" } })
  });
  await client.getLiveTimelines();
  await client.getDailySummaries("2026-12-27");
  assert.deepEqual(purposes, ["schedule_sync", "critical_live_settlement"]);
});

test("historical import requires the two approved EPL seasons, one discovery call and a 200-call reserve", () => {
  const config = { enabled: true, maxCallsPer30Days: 800 };
  const seasonIds = ["sr:season:118689", "sr:season:130281"];
  assert.deepEqual(validateHistoricalImportPlan({ config, seasonIds }), {
    seasonIds, maxCalls: 10, minimumRemaining: 200,
    competitionId: "sr:competition:17",
    discoveryCalls: 1, summaryCallBudget: 9
  });
  const records = [
    { id: "sr:season:118689", name: "Premier League 24/25", competition_id: "sr:competition:17", start_date: "2024-08-16", end_date: "2025-05-25" },
    { id: "sr:season:130281", name: "Premier League 25/26", competition_id: "sr:competition:17", start_date: "2025-08-15", end_date: "2026-05-24" }
  ];
  assert.deepEqual(validateHistoricalSeasonRecords({ seasonIds, seasonRecords: records }), [
    { id: "sr:season:118689", name: "Premier League 24/25", startDate: "2024-08-16", endDate: "2025-05-25" },
    { id: "sr:season:130281", name: "Premier League 25/26", startDate: "2025-08-15", endDate: "2026-05-24" }
  ]);
  assert.throws(() => validateHistoricalSeasonRecords({
    seasonIds, seasonRecords: records.map(row => ({ ...row, competition_id: "sr:competition:1" }))
  }), /SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID/);
  assert.throws(() => validateHistoricalSeasonRecords({
    seasonIds, seasonRecords: records.map(row => ({ ...row, disabled: true }))
  }), /SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID/);
  assert.throws(() => validateHistoricalSeasonRecords({
    seasonIds, seasonRecords: records.map(row => ({ ...row, end_date: "invalid" }))
  }), /SOCCER_V4_HISTORICAL_SEASON_DISCOVERY_INVALID/);
  assert.throws(() => validateHistoricalImportPlan({
    config, seasonIds: ["sr:season:130281", "sr:season:118689"]
  }), /SOCCER_V4_HISTORICAL_SEASONS_INVALID/);
  assert.throws(() => validateHistoricalImportPlan({
    config, seasonIds, maxCalls: 11
  }), /SOCCER_V4_HISTORICAL_BUDGET_INVALID/);
  assert.throws(() => validateHistoricalImportPlan({
    config, seasonIds, minimumRemaining: 199
  }), /SOCCER_V4_HISTORICAL_BUDGET_INVALID/);
  assert.throws(() => validateHistoricalImportPlan({
    config: { ...config, enabled: false }, seasonIds
  }), /SOCCER_V4_DISABLED/);
});

test("historical import flag never enables recurring Soccer v4 workers", () => {
  const env = {
    SPORTRADAR_SOCCER_ENABLED:"false",
    SPORTSBOOK_HISTORICAL_IMPORT_ENABLED:"true",
    SPORTRADAR_SOCCER_API_KEY:"test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS:"800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE:"291",
    SPORTRADAR_SOCCER_RESULTS_RESERVED_CALLS_PER_30_DAYS:"200"
  };
  assert.equal(loadSoccerV4Config(env).enabled,false);
  const config = loadSoccerV4Config(env, { allowHistoricalImport: true });
  assert.equal(config.enabled,true);
  assert.equal(config.resultsReserveCallsPer30Days,200);
});

test("Soccer v4 provider generated_at must be a valid timestamp",()=>{
  assert.equal(parseSoccerGeneratedAt("2026-12-22T04:30:00Z"),"2026-12-22T04:30:00.000Z");
  assert.throws(()=>parseSoccerGeneratedAt(null),/SOCCER_V4_GENERATED_AT_MISSING/);
  assert.throws(()=>parseSoccerGeneratedAt("not-a-timestamp"),/SOCCER_V4_GENERATED_AT_INVALID/);
  assert.throws(()=>parseSoccerGeneratedAt("2026-12-22"),/SOCCER_V4_GENERATED_AT_INVALID/);
});

test("Soccer v4 is disabled by default and does not require a key or quota", () => {
  const config = loadSoccerV4Config({});
  assert.equal(config.enabled, false);
  assert.equal(config.pollIntervalMs, 60 * 60 * 1000);
  assert.equal(config.resultBufferMinutes, 150);
  assert.equal(config.maxLookbackDays, 2);
  assert.equal(config.correctionWatchDays, 7);
  assert.equal(config.maxCallsPerCycle, 2);
});

test("Soccer cursor pages resume immediately; completed dates return to tiered cadence", () => {
  const hourly = 60 * 60 * 1000;
  assert.equal(nextSoccerPollDelayMs({ pagination: { complete: false }, cacheTtlMs: 300_000 }, hourly), 0);
  assert.equal(nextSoccerPollDelayMs({ pagination: { complete: true }, cacheTtlMs: 300_000 }, hourly), hourly);
  assert.equal(nextSoccerPollDelayMs({ pagination: { complete: true } }, hourly), hourly);
});

test("enabled Soccer v4 requires an explicit independent quota and usage baseline", () => {
  assert.throws(() => loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_API_KEY: "test-key"
  }), /SOCCER_MAX_CALLS_PER_30_DAYS/);
  const config = loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true"
  });
  assert.equal(config.maxCallsPer30Days, 800);
  assert.equal(config.initialCallsUsed30Days, 0);
  assert.equal(config.resultsReserveCallsPer30Days, 200);
  assert.equal(config.baseUrl, "https://api.sportradar.com/soccer/trial/v4/en");
  const baselineUsage = loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "100",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true"
  });
  assert.equal(baselineUsage.initialCallsUsed30Days, 100);
  assert.equal(baselineUsage.correctionWatchDays, 7);
  assert.throws(() => loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0"
  }), /requires confirmed Soccer product usage/);
  assert.throws(() => loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_RESULTS_RESERVED_CALLS_PER_30_DAYS: "199"
  }), /quota budget is insufficient/);
  assert.throws(() => loadSoccerV4Config({ SPORTRADAR_SOCCER_POLL_MINUTES: "30" }), /exactly 60 minutes/);
  assert.throws(() => loadSoccerV4Config({ SPORTRADAR_SOCCER_POLL_MINUTES: "90" }), /exactly 60 minutes/);
  assert.throws(() => loadSoccerV4Config({ SPORTRADAR_SOCCER_MAX_CALLS_PER_CYCLE: "3" }), /one or two requests per hourly cycle/);
});

test("Soccer v4 client calls only the Soccer summaries endpoint with x-api-key", async () => {
  const config = loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_SOCCER_API_KEY: "secret-test",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true"
  });
  let requested = "";
  const client = new SoccerV4Client(config, { requireQuota: false, requireQuota: false,
    fetchImpl: async (url, options) => {
      requested = String(url);
      assert.equal(options.headers["x-api-key"], "secret-test");
      return {
        ok: true, status: 200, headers: { get: name => ({ "cache-control": "public, max-age=300, s-maxage=300", "x-max-results": "250", "x-result": "200", "x-offset": "0" })[name] || null },
        json: async () => ({ generated_at: "2026-11-25T00:00:00Z", summaries: [] })
      };
    }
  });
  const response = await client.getDailySummaries("2026-11-25", { start: 0, limit: 200 });
  assert.deepEqual(response.body.summaries, []);
  assert.equal(response.metadata.cacheTtlMs, 300_000);
  assert.ok(requested.endsWith("/soccer/trial/v4/en/schedules/2026-11-25/summaries.json?start=0&limit=200"));
  assert.equal(response.metadata.maxResults, 250);
  assert.doesNotMatch(requested, /oddscomparison/);
});

test("Soccer v4 Competition Seasons uses the documented competition endpoint and validates the response", async () => {
  let requestedUrl = "";
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key", requestTimeoutMs: 1000
  }, {
    requireQuota: false,
    fetchImpl: async (url, init) => {
      requestedUrl = String(url);
      assert.equal(init.headers["x-api-key"], "test-key");
      return new Response(JSON.stringify({
        generated_at: "2026-12-31T00:00:00Z",
        seasons: [
          { id: "sr:season:118689", name: "Premier League 24/25", competition_id: "sr:competition:17" },
          { id: "sr:season:130281", name: "Premier League 25/26", competition_id: "sr:competition:17" }
        ]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  const response = await client.getCompetitionSeasons("sr:competition:17");
  assert.equal(response.body.seasons.length, 2);
  assert.ok(requestedUrl.endsWith("/competitions/sr%3Acompetition%3A17/seasons.json"));
  await assert.rejects(() => client.getCompetitionSeasons("competition:17"), /SOCCER_V4_COMPETITION_ID_INVALID/);
});

test("Soccer v4 Season Summaries uses the documented season endpoint and 100-item pagination", async () => {
  let requestedUrl = "";
  let beforeRequestCount = 0;
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 1000
  }, { requireQuota: false,
    beforeRequest: async () => { beforeRequestCount += 1; },
    fetchImpl: async (url, init) => {
      requestedUrl = String(url);
      assert.equal(init.headers["x-api-key"], "test-key");
      return new Response(JSON.stringify({ generated_at: "2026-12-15T00:00:00Z", summaries: Array.from({ length: 100 }, (_, index) => ({ id: index })) }), {
        status: 200, headers: { "content-type": "application/json", "x-max-results": "381", "x-result": "100" }
      });
    }
  });
  const result = await client.getSeasonSummaries("sr:season:12345", { start: 100, limit: 100 });
assert.ok(requestedUrl.endsWith("/seasons/sr%3Aseason%3A12345/summaries.json?start=100&limit=100"));
  assert.equal(result.metadata.maxResults, 381);
  assert.equal(result.metadata.pageResultCount, 100);
  assert.equal(beforeRequestCount, 1);
  await assert.rejects(() => client.getSeasonSummaries("season:12345"), /SOCCER_V4_SEASON_ID_INVALID/);
  await assert.rejects(() => client.getSeasonSummaries("sr:season:12345", { limit: 101 }), /SOCCER_V4_PAGINATION_INVALID/);
});

test("Soccer v4 quota status reads only the disposable PostgreSQL-derived cache", async () => {
  const config = { maxCallsPer30Days: 800, initialCallsUsed30Days: 799 };
  await assert.rejects(
    getSoccerV4QuotaUsage({ get: async () => null }, config),
    /SOCCER_V4_QUOTA_CACHE_UNAVAILABLE/
  );
  const usage = await getSoccerV4QuotaUsage({
    get: async key => {
      assert.equal(key, __soccerQuota.USAGE_CACHE_KEY);
      return JSON.stringify({ source: "postgresql", usedCalls: 120, quotaLimit: 800 });
    }
  }, config);
  assert.deepEqual(usage, { used: 120, limit: 800, remaining: 680 });
});

test("Soccer v4 parses Cache-Control max-age and safely ignores absent TTL", () => {
  assert.equal(parseSoccerCacheTtlMs("public, max-age=300, s-maxage=300"), 300_000);
  assert.equal(parseSoccerCacheTtlMs("max-age=60"), 60_000);
  assert.equal(parseSoccerCacheTtlMs(null), null);
});
test("Soccer v4 429 stops the request and invokes the shared provider cooldown", async () => {
  const config = loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0"
  });
  let cooldown;
  const client = new SoccerV4Client(config, { requireQuota: false,
    onRateLimit: async value => { cooldown = value; },
    fetchImpl: async () => ({
      ok: false, status: 429,
      headers: { get: name => name === "retry-after" ? "300" : null },
      json: async () => ({})
    })
  });
  await assert.rejects(client.getDailySummaries("2026-11-25"), error =>
    error.code === "SOCCER_V4_RATE_LIMITED" && error.retryAfter === "300"
  );
  assert.deepEqual(cooldown, { retryAfter: "300", httpStatus: 429 });
});

test("fixture pagination resumes the same date before selecting a new date", () => {
  const candidates=["2026-12-17","2026-12-18","2026-12-19"];
  const lastPolls={"2026-12-17":0,"2026-12-18":0,"2026-12-19":0};
  const cursors={"2026-12-17":0,"2026-12-18":0,"2026-12-19":0};
  const input={candidates,lastPolls,cursors,currentDate:"2026-12-17",now:1000,currentPollMs:3600000,futurePollMs:86400000};
  assert.equal(selectDueSoccerFixtureDate(input),"2026-12-17");
  cursors["2026-12-17"]=200;
  assert.equal(selectDueSoccerFixtureDate(input),"2026-12-17",
    "a partial page cursor must be resumed before starting another date");
  cursors["2026-12-17"]=0;
  lastPolls["2026-12-17"]=1000;
  assert.equal(selectDueSoccerFixtureDate(input),"2026-12-18");
  lastPolls["2026-12-18"]=1000;
  assert.equal(selectDueSoccerFixtureDate({...input,forceDate:"2026-12-19"}),"2026-12-19",
    "an explicitly claimed one-time force date bypasses the normal future-date interval");
  assert.throws(()=>selectDueSoccerFixtureDate({...input,forceDate:"2026-12-20"}),
    /SOCCER_V4_FIXTURE_FORCE_DATE_INVALID/);
  cursors["2026-12-19"]=400;
  assert.equal(selectDueSoccerFixtureDate({...input,forceDate:"2026-12-18"}),"2026-12-19",
    "an existing partial page is resumed before a forced date");
  assert.deepEqual(listPartialSoccerFixtureDates(candidates,cursors),["2026-12-19"]);
});

test("Soccer v4 paginates up to 200 events and does not silently drop later pages", () => {
  assert.equal(getSoccerNextPageStart({ start: 0, limit: 200, returned: 200, maxResults: 450 }), 200);
  assert.equal(getSoccerNextPageStart({ start: 200, limit: 200, returned: 200, maxResults: 450 }), 400);
  assert.equal(getSoccerNextPageStart({ start: 400, limit: 200, returned: 50, maxResults: 450 }), 0);
  assert.equal(getSoccerNextPageStart({ start: 0, limit: 200, returned: 200, maxResults: null }), 200);
  assert.equal(getSoccerNextPageStart({ start: 200, limit: 200, returned: 10, maxResults: null }), 0);
  assert.throws(() => getSoccerNextPageStart({ start: 200, limit: 200, returned: 0, maxResults: 450 }), /PAGINATION_STALLED/);
});


const RESULT_NOW = Date.parse("2026-11-27T12:00:00.000Z");
const resultEvent = (scheduledAt, result = {}) => ({ providerEventId: "sr:sport_event:" + Date.parse(scheduledAt), scheduledAt, ...result });

test("complete date without OPEN ticket or correction watch is not reselected", () => {
  const date = "2026-11-26";
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9200001",
      hasOpenTicket: false, correctionWatch: false, modelTraining: true
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.recheckDates, []);
  assert.equal(selectOldestDueSoccerResultDate(
    groups.dates, { [date]: RESULT_NOW - 2 * 60 * 60 * 1000 }, RESULT_NOW,
    60 * 60 * 1000, {}, null, null, groups.recheckDates
  ), null);
});

test("complete date with an OPEN ticket remains eligible for polling", () => {
  const date = "2026-11-26";
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9200002",
      hasOpenTicket: true, correctionWatch: false
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.recheckDates, [date]);
  assert.equal(selectOldestDueSoccerResultDate(
    groups.dates, { [date]: RESULT_NOW - 2 * 60 * 60 * 1000 }, RESULT_NOW,
    60 * 60 * 1000, {}, null, null, groups.recheckDates
  ), date);
});

test("complete date inside correction watch remains eligible for polling", () => {
  const date = "2026-11-26";
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9200003",
      hasOpenTicket: false, correctionWatch: true,
      resultStatus: "closed", resultVerified: true
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.recheckDates, [date]);
  assert.equal(selectOldestDueSoccerResultDate(
    groups.dates, { [date]: RESULT_NOW - 2 * 60 * 60 * 1000 }, RESULT_NOW,
    60 * 60 * 1000, {}, null, null, groups.recheckDates
  ), date);
});

test("incomplete date with a pagination cursor is selected and resumes from that cursor", () => {
  const date = "2026-11-26";
  const cursors = { [date]: 200 };
  const selected = selectOldestDueSoccerResultDate(
    [date], {}, RESULT_NOW, 60 * 60 * 1000, cursors, null, null, []
  );
  assert.equal(selected, date);
  assert.equal(cursors[selected], 200);
});

test("Soccer result polling includes recent closed fixtures for model learning without requiring tickets", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9100001",
      hasOpenTicket: true, resultStatus: "ended", resultVerified: false
    }),
    resultEvent("2026-11-26T09:00:00.000Z", {
      providerEventId: "sr:sport_event:9100002",
      hasOpenTicket: false, modelTraining: true, correctionWatch: false,
      resultStatus: "closed", resultVerified: false
    }),
    resultEvent("2026-11-26T10:00:00.000Z", {
      providerEventId: "sr:sport_event:9100003",
      hasOpenTicket: false, modelTraining: false, correctionWatch: false,
      resultStatus: "ended", resultVerified: false
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-26"]);
  assert.equal(groups.candidateCount, 2);
});

test("verified final results stay in daily polling during the settlement correction watch", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-25T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9100003",
      hasOpenTicket: false, correctionWatch: true,
      resultStatus: "closed", resultVerified: true,
      providerGeneratedAt: "2026-11-25T10:00:00.000Z"
    })
  ], { now: RESULT_NOW, maxLookbackDays: 2, correctionWatchDays: 7 });
  assert.deepEqual(groups.dates, ["2026-11-25"]);
  assert.equal(groups.candidateCount, 0);
  assert.equal(groups.correctionWatchCount, 1);
});

test("settled events outside the correction window are not returned as correction-watch candidates", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-18T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9100004",
      hasOpenTicket: false, correctionWatch: false,
      resultStatus: "closed", resultVerified: true
    })
  ], { now: RESULT_NOW, maxLookbackDays: 2 });
  assert.deepEqual(groups.dates, []);
  assert.equal(groups.correctionWatchCount, 0);
});

test("recently settled old event remains in correction watch beyond pending-result lookback", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-18T08:00:00.000Z", {
      providerEventId: "sr:sport_event:9100005",
      hasOpenTicket: false, correctionWatch: true,
      resultStatus: "closed", resultVerified: true
    })
  ], { now: RESULT_NOW, maxLookbackDays: 2 });
  assert.deepEqual(groups.dates, ["2026-11-18"]);
  assert.equal(groups.correctionWatchCount, 1);
});

test("Soccer result candidates skip a date when every tracked event has verified closed results", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      resultStatus: "closed", resultVerified: true,
      providerGeneratedAt: "2026-11-26T10:00:00.000Z"
    }),
    resultEvent("2026-11-26T09:00:00.000Z", {
      resultStatus: "closed", resultVerified: true,
      providerGeneratedAt: "2026-11-26T11:00:00.000Z"
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, []);
  assert.equal(groups.candidateCount, 0);
});

test("Soccer result candidates include pending events on older dates and select the oldest due date", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-24T08:00:00.000Z", { resultStatus: "ended", resultVerified: false }),
    resultEvent("2026-11-26T08:00:00.000Z", { resultStatus: "closed", resultVerified: true, providerGeneratedAt: "2026-11-26T10:00:00Z" })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-24"]);
  assert.equal(selectOldestDueSoccerResultDate(groups.dates, {}, RESULT_NOW, 60 * 60 * 1000, {}, null, null, groups.recheckDates), "2026-11-24");
});

test("Soccer result worker makes zero requests when there are no eligible candidates", () => {
  const groups = buildSoccerResultCandidateGroups([], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, []);
  assert.equal(selectOldestDueSoccerResultDate(groups.dates, {}, RESULT_NOW), null);
});

test("Soccer result candidates beyond the ordinary lookback remain on automatic polling", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-18T08:00:00.000Z", { providerEventId: "sr:sport_event:9100040", resultStatus: "ended", resultVerified: false })
  ], { now: RESULT_NOW, maxLookbackDays: 7 });
  assert.deepEqual(groups.dates, ["2026-11-18"]);
  assert.equal(groups.candidateCount, 1);
  assert.equal(groups.correctionWatchCount, 0);
});

test("Soccer ended remains pending while provider-confirmed closed is final without generated_at", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z", {
      resultStatus: "ended", resultVerified: true,
      providerGeneratedAt: "2026-11-26T10:00:00.000Z"
    }),
    resultEvent("2026-11-26T09:00:00.000Z", {
      resultStatus: "closed", resultVerified: true,
      providerGeneratedAt: "not-a-timestamp"
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-26"]);
  assert.equal(groups.candidateCount, 1);
});

test("Soccer result date rotation skips a just-polled oldest date until the next interval", () => {
  const dates = ["2026-11-24", "2026-11-25"];
  assert.equal(selectOldestDueSoccerResultDate(dates, { "2026-11-24": RESULT_NOW }, RESULT_NOW, 60_000, {}, null, null, dates), "2026-11-25");
  assert.equal(selectOldestDueSoccerResultDate(dates, { "2026-11-24": RESULT_NOW }, RESULT_NOW + 60_000, 60_000, {}, null, null, dates), "2026-11-24");
});


test("Soccer scheduler prioritizes today, then unfinished cursors, then oldest historical date", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z"), today = "2026-11-28";
  const dates = ["2026-11-24", "2026-11-25", today], interval = date => date === today ? 3600000 : 86400000;
  const polls = { "2026-11-24": 0, "2026-11-25": 0, [today]: now - 3600000 };
  assert.equal(selectOldestDueSoccerResultDate(dates, polls, now, 3600000, { "2026-11-24": 100, [today]: 0 }, interval, today, dates), today);
  assert.equal(selectOldestDueSoccerResultDate(dates, { ...polls, [today]: now }, now, 3600000, { "2026-11-24": 100 }, interval, today, dates), "2026-11-24");
  assert.equal(selectOldestDueSoccerResultDate(dates, { ...polls, [today]: now }, now, 3600000, { "2026-11-25": 100 }, interval, today, dates), "2026-11-25");
});

test("Soccer result polling is hourly for today and daily for historical dates", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  const dates = ["2026-11-26", "2026-11-28"];
  const interval = date => date === "2026-11-28" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  assert.equal(selectOldestDueSoccerResultDate(dates, { "2026-11-26": now - 23 * 60 * 60 * 1000, "2026-11-28": now - 30 * 60 * 1000 }, now, 60 * 60 * 1000, {}, interval, null, dates), null);
  assert.equal(selectOldestDueSoccerResultDate(dates, { "2026-11-26": now - 24 * 60 * 60 * 1000, "2026-11-28": now - 30 * 60 * 1000 }, now, 60 * 60 * 1000, {}, interval, null, dates), "2026-11-26");
  assert.equal(selectOldestDueSoccerResultDate(dates, { "2026-11-26": now, "2026-11-28": now - 60 * 60 * 1000 }, now, 60 * 60 * 1000, {}, interval, null, dates), "2026-11-28");
});

test("Soccer result buffer excludes kickoffs that have not passed the configured buffer", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-27T10:00:00.000Z", { resultStatus: "unknown" })
  ], { now: RESULT_NOW, bufferMinutes: 150 });
  assert.deepEqual(groups.dates, []);
  assert.equal(groups.candidateCount, 0);
});


test("Soccer event without a stored result remains a candidate before cancellation is persisted", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00.000Z")
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-26"]);
  assert.equal(groups.candidateCount, 1);
});


test("Soccer 381-event date paginates 200 then 181 and completes from X-Result headers", () => {
  const firstNext = getSoccerNextPageStart({
    start: 0, limit: 200, returned: 200, maxResults: 381, resultCountHeader: 200
  });
  assert.equal(firstNext, 200);
  const secondNext = getSoccerNextPageStart({
    start: firstNext, limit: 200, returned: 181, maxResults: 381, resultCountHeader: 381
  });
  assert.equal(secondNext, 0);
  assert.equal(selectOldestDueSoccerResultDate(
    ["2026-11-24", "2026-11-25"],
    { "2026-11-24": RESULT_NOW, "2026-11-25": RESULT_NOW },
    RESULT_NOW, 60 * 60 * 1000,
    { "2026-11-24": firstNext }
  ), "2026-11-24");
});

test("Soccer postponed event with replaced_by becomes an automatic full-leg void", () => {
  const normalized = normalizeSoccerResult({
    sport_event: { id: "sr:match:7001", replaced_by: { id: "sr:sport_event:8001" } },
    sport_event_status: { status: "postponed" }
  }, { requireQuota: false, generatedAt: "2026-11-26T12:00:00Z", receivedAt: "2026-11-27T12:00:00Z" });
  assert.equal(normalized.eventId, "sr:sport_event:7001");
  assert.equal(normalized.replacedBy, "sr:sport_event:8001");
  assert.equal(normalized.validationRequired, false);
  assert.equal(normalized.verified, true);
  assert.equal(normalized.isFinal, true);
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", {
      resultStatus: "postponed", resultVerified: true, providerPayload: normalized.payload
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, []);
  assert.equal(groups.candidateCount, 0);
});

test("Soccer suspended remains a result candidate", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", { resultStatus: "suspended" })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-26"]);
});

test("Soccer cancelled is provider-confirmed terminal state and can be voided without a score", () => {
  const result = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:9001" },
    sport_event_status: { status: "cancelled", home_score: 2, away_score: 1 }
  }, { generatedAt: "2026-11-26T12:00:00Z", receivedAt: "2026-11-27T12:00:00Z" });
  assert.equal(result.isFinal, true);
  assert.equal(result.verified, true);
  assert.equal(result.homeScore, null);
  assert.equal(result.awayScore, null);
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", {
      resultStatus: "cancelled", resultVerified: true,
      providerGeneratedAt: "2026-11-26T12:00:00Z"
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, []);
});

test("closed result derives regulation score only from both regular periods, excluding extra time", () => {
  const result = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:9100099" },
    sport_event_status: {
      status: "closed", home_score: 2, away_score: 1,
      period_scores: [
        { type: "regular_period", number: 1, home_score: 0, away_score: 0 },
        { type: "regular_period", number: 2, home_score: 1, away_score: 0 },
        { type: "overtime", number: 1, home_score: 1, away_score: 1 }
      ]
    }
  });
  assert.equal(result.homeScore, 1);
  assert.equal(result.awayScore, 0);
  assert.equal(result.totalHomeScore, 2);
  assert.equal(result.totalAwayScore, 1);
  assert.equal(result.verified, true);
  assert.equal(result.validationRequired, false);
});

test("closed result with incomplete regular periods remains quarantined", () => {
  const result = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:9100100" },
    sport_event_status: {
      status: "closed", home_score: 1, away_score: 0,
      period_scores: [
        { type: "regular_period", number: 1, home_score: 1, away_score: 0 }
      ]
    }
  });
  assert.equal(result.homeScore, null);
  assert.equal(result.awayScore, null);
  assert.equal(result.verified, false);
  assert.equal(result.validationRequired, true);
});

test("closed result without verified normal-time scores stays in automatic polling", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", {
      resultStatus: "closed",
      resultVerified: false,
      providerPayload: { soccer_v4: { validation_required: true, validation_reason: "normal_time_score_unavailable" } }
    })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, ["2026-11-26"]);
  assert.equal(groups.candidateCount, 1);
});

test("provider-confirmed abandoned event is automatically finalized without another poll", () => {
  const normalized = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:7010" },
    sport_event_status: { status: "abandoned" }
  });
  assert.equal(normalized.verified, true);
  assert.equal(normalized.isFinal, true);
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", { resultStatus: "abandoned", resultVerified: true })
  ], { now: RESULT_NOW });
  assert.deepEqual(groups.dates, []);
  assert.equal(groups.candidateCount, 0);
});

test("Soccer match and sport_event prefixes normalize to one ID and duplicate summaries", () => {
  assert.equal(normalizeSportEventId("sr:match:123"), "sr:sport_event:123");
  assert.equal(normalizeSportEventId("sr:sport_event:123"), "sr:sport_event:123");
  assert.equal(normalizeSportEventId("other:match:123"), null);
  const results = normalizeSoccerResults({
    generated_at: "2026-11-26T12:00:00Z",
    summaries: [
      { sport_event: { id: "sr:match:123" }, sport_event_status: { status: "ended" } },
      { sport_event: { id: "sr:sport_event:123" }, sport_event_status: { status: "closed", home_score: 1, away_score: 0, home_normaltime_score: 1, away_normaltime_score: 0 } }
    ]
  }, "2026-11-27T12:00:00Z");
  assert.equal(results.length, 1);
  assert.equal(results[0].eventId, "sr:sport_event:123");
  assert.equal(results[0].status, "closed");
  assert.equal(results[0].homeScore, 1);
});


test("Soccer candidate repository deduplicates sr:match and sr:sport_event aliases", () => {
  const groups = buildSoccerResultCandidateGroups([
    resultEvent("2026-11-26T08:00:00Z", { providerEventId: "sr:match:123" }),
    resultEvent("2026-11-26T08:00:00Z", { providerEventId: "sr:sport_event:123" })
  ], { now: RESULT_NOW });
  assert.equal(groups.candidateCount, 1);
  assert.deepEqual(groups.dates, ["2026-11-26"]);
});

test("Soccer result remains verified when generated_at is absent and receipt time stays separate", () => {
  const results = normalizeSoccerResults({
    summaries: [{
      sport_event: { id: "sr:sport_event:9002" },
      sport_event_status: { status: "closed", home_score: 2, away_score: 1, home_normaltime_score: 2, away_normaltime_score: 1 }
    }]
  }, "2026-11-27T12:00:00Z");
  assert.equal(results.length, 1);
  assert.equal(results[0].providerGeneratedAt, null);
  assert.equal(results[0].verified, true);
  assert.equal(results[0].scorePeriod, "NORMAL_TIME");
  assert.equal(results[0].receivedAt, "2026-11-27T12:00:00.000Z");
});

test("Soccer FT 1X2 uses normal-time scores and preserves extra-time totals only for audit", () => {
  const result = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:9003" },
    sport_event_status: {
      status: "closed",
      home_normaltime_score: 1,
      away_normaltime_score: 2,
      home_overtime_score: 2,
      away_overtime_score: 0,
      home_score: 3,
      away_score: 2
    }
  });
  assert.equal(result.homeScore, 1);
  assert.equal(result.awayScore, 2);
  assert.equal(result.totalHomeScore, 3);
  assert.equal(result.totalAwayScore, 2);
  assert.equal(result.verified, true);
  assert.equal(result.scorePeriod, "NORMAL_TIME");
});

test("federation-decided and scout-abandoned results remain unverified for automatic retry", () => {
  for (const patch of [{ decided_by_fed: true }, { scout_abandoned: true }]) {
    const result = normalizeSoccerResult({
      sport_event: { id: "sr:sport_event:9005" },
      sport_event_status: {
        status: "closed", home_score: 2, away_score: 1,
        home_normaltime_score: 2, away_normaltime_score: 1, ...patch
      }
    });
    assert.equal(result.verified, false);
    assert.equal(result.validationRequired, true);
    assert.equal(result.validationReason, patch.decided_by_fed ? "result_decided_by_federation" : "result_scout_abandoned");
  }
});

test("Soccer closed result without normal-time scores stays unverified for automatic retry", () => {
  const result = normalizeSoccerResult({
    sport_event: { id: "sr:sport_event:9004" },
    sport_event_status: { status: "closed", home_score: 3, away_score: 2 }
  });
  assert.equal(result.homeScore, null);
  assert.equal(result.awayScore, null);
  assert.equal(result.verified, false);
  assert.equal(result.validationRequired, true);
  assert.equal(result.validationReason, "normal_time_score_unavailable");
});

test("Soccer v4 rejects a polling cadence that exceeds remaining rolling quota", () => {
  assert.throws(() => loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "500",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "480",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true",
    SPORTRADAR_SOCCER_POLL_MINUTES: "60"
  }), /quota budget is insufficient/);
  assert.throws(() => loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true",
    SPORTRADAR_SOCCER_POLL_MINUTES: "90"
  }), /exactly 60 minutes/);
});


test("fixture quota reserve defaults to at least 200 calls while protecting result monitoring", () => {
  const config = loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true"
  });
  assert.equal(config.resultsReserveCallsPer30Days, 200);
});

test("Soccer v4 daily schedules use the documented schedules endpoint and validate dates", async () => {
  let requestedUrl = "";
  let beforeRequestCount = 0;
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 1000
  }, { requireQuota: false,
    beforeRequest: async () => { beforeRequestCount += 1; },
    fetchImpl: async (url, init) => {
      requestedUrl = String(url);
      assert.equal(init.headers["x-api-key"], "test-key");
      return new Response(JSON.stringify({ generated_at: "2026-12-15T00:00:00Z", schedules: [] }), {
        status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=1" }
      });
    }
  });
  const result = await client.getDailySchedules("2026-12-15", { start: 0, limit: 200 });
  assert.match(requestedUrl, /\/schedules\/2026-12-15\/schedules\.json\?start=0&limit=200$/);
  assert.equal(result.metadata.pageResultCount, 0);
  assert.equal(beforeRequestCount, 1);
  await assert.rejects(() => client.getDailySchedules("not-a-date"), /SOCCER_V4_DATE_INVALID/);
});

test("Soccer v4 in-flight HTTP requests abort immediately when the worker shutdown signal fires", async () => {
  const controller = new AbortController();
  let requestStarted = false;
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 15_000
  }, { requireQuota: false,
    signal: controller.signal,
    fetchImpl: async (_url, { signal }) => {
      requestStarted = true;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    }
  });
  const request = client.getDailySummaries("2026-12-18");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requestStarted, true);
  controller.abort();
  await assert.rejects(request, error => error.name === "AbortError");
});

test("Soccer v4 Live Timelines returns the complete live match timeline snapshot", async () => {
  let requestedUrl = "";
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 1000
  }, { requireQuota: false,
    fetchImpl: async url => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({ sport_event_timelines: [{
        id: "sr:sport_event:12345",
        sport_event_status: { status: "live" },
        timeline: [{ id: 10, type: "goal" }]
      }]}), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
  });
  const result = await client.getLiveTimelines();
  assert.match(requestedUrl, /\/schedules\/live\/timelines\.json$/);
  assert.equal(result.body.sport_event_timelines[0].timeline[0].type, "goal");
});

test("Soccer v4 Live Timelines Delta reads the documented live delta response", async () => {
  let requestedUrl = "";
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 1000
  }, { requireQuota: false,
    fetchImpl: async url => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({ sport_event_timeline_deltas: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
  });
  const result = await client.getLiveTimelinesDelta();
  assert.match(requestedUrl, /\/schedules\/live\/timelines_delta\.json$/);
  assert.deepEqual(result.body.sport_event_timeline_deltas, []);
});

test("Soccer v4 live status preserves regulation/full score, periods, clock and winner",()=>{
  assert.equal(normalizeSoccerV4LiveStatus({}),null);
  assert.equal(normalizeSoccerV4LiveStatus({status:""}),null);
  const liveStatus=normalizeSoccerV4LiveStatus({
    status:"live",
    match_status:"overtime",
    home_normaltime_score:2,
    away_normaltime_score:1,
    home_score:3,
    away_score:2,
    period_scores:[
      {type:"regular_period",number:1,home_score:1,away_score:0},
      {type:"regular_period",number:2,home_score:1,away_score:1},
      {type:"overtime",home_score:1,away_score:1},
      {type:"penalties",home_score:4,away_score:3}
    ],
    clock:{played:"105:00"},
    winner_id:"sr:competitor:1"
  },"2026-12-28T04:00:00Z");
  assert.equal(liveStatus.homeScore,2);
  assert.equal(liveStatus.awayScore,1);
  assert.equal(liveStatus.totalHomeScore,3);
  assert.equal(liveStatus.totalAwayScore,2);
  assert.equal(liveStatus.periodScores.length,4);
  assert.deepEqual(liveStatus.clock,{played:"105:00"});
  assert.equal(liveStatus.winnerId,"sr:competitor:1");
  assert.equal(liveStatus.matchStatus,"overtime");
  assert.equal(liveStatus.generatedAt,"2026-12-28T04:00:00.000Z");
});

test("Soccer v4 timeline maps replacement event IDs and confirmation flags",()=>{
  const metadata=normalizeSoccerV4TimelineEventMetadata({
    sport_event_timeline:{
      id:"sr:sport_event:12345",
      replaced_by:"sr:sport_event:67890",
      start_time_confirmed:true,
      date_confirmed:true
    }
  });
  assert.deepEqual(metadata,{
    replacedBy:"sr:sport_event:67890",
    startTimeConfirmed:true,
    dateConfirmed:true
  });
});

test("Soccer v4 timeline delta maps sport_event_timeline_delta IDs and dangerous incidents", () => {
  const rows = normalizeSoccerV4TimelineItems({
    sport_event_timeline_deltas: [{
      sport_event_timeline: {
        id: "sr:sport_event:12345",
        start_time: "2026-12-15T10:00:00Z",
        sport_event_status: {
          status: "live",
          match_situation: { status: "dangerous", updated_at: "2026-12-15T10:20:00Z" }
        },
        timeline: [
          { id: 1, type: "goal" },
          { id: 2, type: "card", card_description: "red_card" },
          { id: 3, type: "video_assistant_referee", description: "no_goal" },
          { id: 4, type: "video_assistant_referee_over", description: "call_overturned" },
          { id: 5, type: "penalty", method: "penalty" },
          { id: 6, type: "video_assistant_referee_over", description: "red_card" },
          { id: 7, type: "card", card_description: "yellow_card", description: "second_yellow" }
        ]
      }
    }]
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].eventId, "sr:sport_event:12345");
  assert.deepEqual(rows[0].timeline.map(classifySoccerV4TimelineIncident).filter(Boolean).map(x => x.incidentType),
    ["GOAL", "RED_CARD", "VAR", "PENALTY", "RED_CARD"]);
  assert.equal(classifySoccerV4TimelineIncident(rows[0].timeline[3]),null);
  assert.equal(classifySoccerV4TimelineIncident(rows[0].timeline[5]),null);
  assert.equal(classifySoccerV4MatchSituation(rows[0].status).incidentType, "UNKNOWN_INCIDENT");
});


test("main FT/HT lines follow Poisson probabilities instead of fixed 2.5 and -0.5 lines",()=>{
  const defensive=calculateSoccerFairMarkets({homeGoalBaseline:0.95,awayGoalBaseline:0.75});
  const aggressive=calculateSoccerFairMarkets({homeGoalBaseline:1.95,awayGoalBaseline:1.75});
  const defensiveMain=selectMainSoccerMarkets(defensive.markets);
  const aggressiveMain=selectMainSoccerMarkets(aggressive.markets);
  assert.equal(defensiveMain.length,6);
  assert.equal(aggressiveMain.length,6);
  const line=(rows,code)=>rows.find(m=>m.marketCode===code&&m.periodCode==="FT").lineValue;
  assert.ok(Number(line(aggressiveMain,"SOCCER_TOTALS_2WAY"))>Number(line(defensiveMain,"SOCCER_TOTALS_2WAY")));
  assert.notEqual(line(defensiveMain,"SOCCER_TOTALS_2WAY"),line(aggressiveMain,"SOCCER_TOTALS_2WAY"));
});

test("an established side still contributes Elo signal against a cold-start opponent",()=>{
  const model=calculateSoccerFairMarkets({homeRating:1700,awayRating:1500,homeMatches:12,awayMatches:0});
  assert.ok(model.expectedHomeGoals>1.45);
});


test("Soccer ingestion flag requires the exact string true", () => {
  for (const value of [undefined, "", "false", "TRUE", "True", "1"]) {
    assert.equal(loadSoccerV4Config({ SPORTRADAR_SOCCER_ENABLED: value }).enabled, false);
  }
  assert.equal(loadSoccerV4Config({
    SPORTRADAR_SOCCER_ENABLED: "true",
    SPORTRADAR_SOCCER_API_KEY: "test-key",
    SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
    SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
    SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true"
  }).enabled, true);
});


test("Soccer v4 client classifies schedules, results, live timelines and historical calls", async () => {
  const purposes = [];
  const client = new SoccerV4Client({
    baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
    apiKey: "test-key",
    requestTimeoutMs: 1000
  }, { requireQuota: false,
    beforeRequest: async (_signal, request) => { purposes.push(request.purpose); },
    fetchImpl: async url => {
      const path = String(url);
      const body = path.endsWith("timelines_delta.json")
        ? { sport_event_timeline_deltas: [] }
        : path.includes("/schedules/live/")
          ? { sport_event_timelines: [] }
          : path.includes("/seasons/")
          ? { summaries: [] }
          : path.endsWith("/schedules.json?start=0&limit=200")
            ? { schedules: [] }
            : { summaries: [] };
      return new Response(JSON.stringify(body), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
  });
  await client.getDailySchedules("2026-12-15");
  await client.getDailySummaries("2026-12-15");
  await client.getLiveTimelines();
  await client.getLiveTimelinesDelta();
  await client.getSeasonSummaries("sr:season:12345");
  assert.deepEqual(purposes, [
    "schedule_sync",
    "critical_live_settlement",
    "schedule_sync",
    "schedule_sync",
    "historical_bulk"
  ]);
});
