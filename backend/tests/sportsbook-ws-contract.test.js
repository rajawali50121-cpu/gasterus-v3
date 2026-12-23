import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { publishSportsbookEvent } from "../src/sportsbook-next/odds-publisher.js";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("WebSocket tickets are short-lived, one-time, and bound to the active member session", async () => {
  const [ticket, auth] = await Promise.all([
    read("../src/sportsbook-next/ws-ticket.js"),
    read("../src/auth.js")
  ]);
  assert.match(ticket, /randomBytes\(24\)/);
  assert.match(ticket, /EX: TICKET_TTL_SECONDS/);
  assert.match(ticket, /redis\.eval\(CONSUME_TICKET_SCRIPT/);
  assert.match(ticket, /isMemberSessionBindingActive\(binding\)/);
  assert.match(auth, /session:member:/);
  assert.match(auth, /active\.userId===binding\.userId/);
  assert.match(auth, /active\?\.channel==="MEMBER"/);
});

test("WebSocket publisher increments and publishes through the injected process-local Redis client", async t => {
  for (const processName of ["api", "worker"]) {
    await t.test(processName, async () => {
      const calls = [];
      const redisClient = {
        async incr(key) {
          calls.push({ operation: "incr", key });
          return 73;
        },
        async publish(channel, payload) {
          calls.push({ operation: "publish", channel, payload });
          return 1;
        }
      };
      const data = { reason: "TEST_ONLY" };
      const message = await publishSportsbookEvent("SNAPSHOT", data, { redisClient });

      assert.deepEqual(calls.map(call => call.operation), ["incr", "publish"]);
      assert.equal(calls[0].key, "sb:ws:seq");
      assert.equal(calls[1].channel, "sportsbook:ws:events:v1");
      assert.deepEqual(JSON.parse(calls[1].payload), message);
      assert.equal(message.seq, 73);
      assert.equal(message.type, "SNAPSHOT");
      assert.deepEqual(message.data, data);
    });
  }
});

test("worker market creation receives its connected Redis client while API calls default to the API client", async () => {
  const [publisher, marketService, modelWorker, gateway] = await Promise.all([
    read("../src/sportsbook-next/odds-publisher.js"),
    read("../src/sportsbook-next/internal-market-service.js"),
    read("../src/sportsbook-next/internal-model-worker.js"),
    read("../src/sportsbook-next/ws-gateway.js")
  ]);
  assert.match(publisher, /redisClient\.incr\(SPORTSBOOK_WS_SEQUENCE_KEY\)/);
  assert.match(publisher, /redisClient\.publish\(SPORTSBOOK_WS_CHANNEL/);
  assert.match(marketService, /redisClient = apiRedis/);
  assert.match(marketService, /reason:"MARKET_UPDATED"\},\{redisClient\}/);
  assert.match(modelWorker, /redisClient:redis/);
  assert.match(modelWorker, /cleanup\.suspendedMarkets>0[\s\S]*reason:"MODEL_CLEANUP"/);
  assert.match(gateway, /new WebSocketServer\(\{ noServer: true/);
  assert.match(gateway, /HEARTBEAT_MS = 25_000/);
  assert.match(gateway, /RESYNC_MIN_INTERVAL_MS = 5_000/);
  assert.match(gateway, /client\.lastResyncAt/);
  assert.match(gateway, /redis\.eval\(RATE_LIMIT_SCRIPT/);
  assert.match(gateway, /createSnapshotMessage\(\{ broadcast: false \}\)/);
  assert.match(gateway, /await createSnapshotMessage\(\)/);
  assert.doesNotMatch(gateway, /publishSportsbookEvent\("PING"/);
  assert.match(gateway, /bettable: outcome\.bettable === true && readiness\.enabled === true/);
  assert.match(gateway, /MARKET_STATUS/);
  assert.match(gateway, /readInternalSportsbookLiveSnapshot/);
  assert.match(gateway, /publicLiveEvents/);
  assert.doesNotMatch(gateway, /sessionToken|Authorization/);
});

test("Cloudflare proxy preserves the WebSocket upgrade and frontend uses sequence/fallback guards", async () => {
  const [worker, frontend] = await Promise.all([
    read("../../frontend/_worker.js"),
    read("../../frontend/js/sportsbook-v2.js")
  ]);
  assert.match(worker, /pathname === '\/ws\/sportsbook'/);
  assert.match(worker, /new Request\(backendOrigin \+ url\.pathname \+ url\.search/);
  assert.match(frontend, /message\.seq<=realtimeSequence/);
  assert.match(frontend, /socket\.send\("RESYNC"\)/);
  assert.match(frontend, /readyState!==WebSocket\.OPEN/);
  assert.match(frontend, /selectedLegsNeedReview\(\)/);
  assert.doesNotMatch(frontend, /snapshot\.events\.length===0\|\|/);
  assert.match(frontend, /FEED TERSINKRON — BELUM ADA ODDS AKTIF/);
  assert.match(frontend, /priceSuspended/);
  assert.match(frontend, /currentOdds===leg\.expectedOdds[\s\S]*leg\.priceChanged=false/);
  assert.match(frontend, /message\.type==="PING".*applyLiveEvents/);
  assert.doesNotMatch(frontend, /searchParams\.set\(["']token["']/);
});
