import test from "node:test";
import assert from "node:assert/strict";
import { createAiToolkitClient } from "../src/sportsbook-next/ai-toolkit-client.js";
import { loadAiToolkitQuotaLimit, reserveAiToolkitCall, __aiToolkitQuota } from "../src/sportsbook-next/ai-toolkit-quota.js";

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body)
  };
}

test("AI Toolkit requires its dedicated key and never falls back to Soccer/Odds keys", () => {
  assert.throws(
    () => createAiToolkitClient({ SPORTRADAR_API_KEY: "odds-or-soccer-key" }),
    error => error.code === "SPORTRADAR_AI_TOOLKIT_KEY_MISSING"
  );
});

test("AI Toolkit schedule call uses Toolkit /schedule and the dedicated key header", async () => {
  let requestedUrl;
  let requestOptions;
  const client = createAiToolkitClient({
    SPORTRADAR_AI_TOOLKIT_API_KEY: "toolkit-test-key",
    SPORTRADAR_API_KEY: "must-not-be-used"
  }, {
    fetchImpl: async (url, options) => {
      requestedUrl = new URL(url);
      requestOptions = options;
      return response({ results: [], total: 0 });
    }
  });
  const result = await client.searchSoccerSchedule({
    league: "Premier League",
    startDate: "2026-12-01",
    endDate: "2026-12-07",
    limit: 10
  });
  assert.deepEqual(result.results, []);
  assert.equal(requestedUrl.origin, "https://api.sportradar.com");
  assert.equal(requestedUrl.pathname, "/toolkit/production/v2/en/schedule");
  assert.equal(requestedUrl.searchParams.get("sport"), "soccer");
  assert.equal(requestedUrl.searchParams.get("league"), "Premier League");
  assert.equal(requestOptions.headers["x-api-key"], "toolkit-test-key");
  assert.equal(requestOptions.method, "GET");
});

test("AI Toolkit game summary uses only Toolkit /game and a game ID returned by schedule", async () => {
  let requestedUrl;
  const client = createAiToolkitClient({ SPORTRADAR_AI_TOOLKIT_API_KEY: "toolkit-test-key" }, {
    fetchImpl: async url => {
      requestedUrl = new URL(url);
      return response({
        game: { id: "578b0dcb-6f7b-4b56-a7e7-fcab633ea591", sport: "soccer", status: "closed" },
        teams: [{ side: "home", score: 1 }, { side: "away", score: 0 }]
      });
    }
  });
  const result = await client.getSoccerGameSummary({ gameId: "578b0dcb-6f7b-4b56-a7e7-fcab633ea591" });
  assert.equal(result.game.sport, "soccer");
  assert.equal(requestedUrl.pathname, "/toolkit/production/v2/en/game");
  assert.equal(requestedUrl.searchParams.get("gameId"), result.game.id);
  assert.doesNotMatch(requestedUrl.href, /soccer\/trial|oddscomparison/i);
});

test("AI Toolkit rejects a non-Soccer summary", async () => {
  const client = createAiToolkitClient({ SPORTRADAR_AI_TOOLKIT_API_KEY: "toolkit-test-key" }, {
    fetchImpl: async () => response({
      game: { id: "578b0dcb-6f7b-4b56-a7e7-fcab633ea591", sport: "baseball" },
      teams: []
    })
  });
  await assert.rejects(
    client.getSoccerGameSummary({ gameId: "578b0dcb-6f7b-4b56-a7e7-fcab633ea591" }),
    error => error.code === "SPORTRADAR_AI_TOOLKIT_GAME_NOT_SOCCER"
  );
});

test("AI Toolkit entitlement denial is fail-closed and is not retried", async () => {
  let calls = 0;
  const client = createAiToolkitClient({ SPORTRADAR_AI_TOOLKIT_API_KEY: "toolkit-test-key" }, {
    fetchImpl: async () => { calls += 1; return response({ message: "denied" }, 403); }
  });
  await assert.rejects(
    client.getSoccerGameSummary({ gameId: "578b0dcb-6f7b-4b56-a7e7-fcab633ea591" }),
    error => error.code === "SPORTRADAR_AI_TOOLKIT_NOT_ENTITLED" && error.status === 403
  );
  assert.equal(calls, 1);
});

test("AI Toolkit quota key is independent and GASTERUS leaves 100 calls of provider allowance", () => {
  assert.equal(__aiToolkitQuota.CALLS_KEY, "sportradar:ai-toolkit:quota:calls:v1");
  assert.notEqual(__aiToolkitQuota.CALLS_KEY, "sportsbook:next:sportradar:quota:v1");
  assert.notEqual(__aiToolkitQuota.CALLS_KEY, "sportsbook:soccer-v4:quota:calls:v1");
  assert.equal(loadAiToolkitQuotaLimit({}), 900);
  assert.equal(loadAiToolkitQuotaLimit({ SPORTRADAR_AI_TOOLKIT_MAX_CALLS_PER_30_DAYS: "750" }), 750);
  assert.throws(() => loadAiToolkitQuotaLimit({ SPORTRADAR_AI_TOOLKIT_MAX_CALLS_PER_30_DAYS: "1000" }));
});

test("AI Toolkit call reservation is atomic and fails closed at the internal budget", async () => {
  let options;
  const redis = {
    eval: async (script, args) => {
      assert.equal(script, __aiToolkitQuota.RESERVE_SCRIPT);
      options = args;
      return [1, 2, 900];
    }
  };
  const usage = await reserveAiToolkitCall(redis, { now: 1_800_000_000_000, limit: 900 });
  assert.deepEqual(usage, {
    used: 2, limit: 900, remaining: 898,
    window: "rolling_30_days", source: "gasterus_redis_reservation"
  });
  assert.deepEqual(options.keys, [__aiToolkitQuota.CALLS_KEY]);
  assert.equal(Number(options.arguments[1]), __aiToolkitQuota.WINDOW_MS);

  const exhaustedRedis = { eval: async () => [0, 900, 900] };
  await assert.rejects(
    reserveAiToolkitCall(exhaustedRedis, { limit: 900 }),
    error => error.code === "SPORTRADAR_AI_TOOLKIT_QUOTA_EXHAUSTED" && error.status === 429
  );
});
