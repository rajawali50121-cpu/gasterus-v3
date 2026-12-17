import test from "node:test";
import assert from "node:assert/strict";
import { writeInternalModelHeartbeat } from "../src/sportsbook-next/internal-model-heartbeat.js";

function fakeRedis() {
  const writes = [];
  return {
    writes,
    async set(key, value, options) {
      writes.push({ key, value, options });
      return "OK";
    }
  };
}

test("refreshes status and heartbeat every pulse while a healthy model cycle is running", async () => {
  const redis = fakeRedis();
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  const previous = {
    healthy: false,
    lastCycleHealthy: true,
    completedAt: "2026-12-17T11:25:00.000Z",
    published: { markets: 500, failed: 0 }
  };

  const status = await writeInternalModelHeartbeat(redis, previous, {
    now,
    cycleInProgress: true
  });

  assert.equal(status.healthy, true);
  assert.equal(status.cycleInProgress, true);
  assert.equal(status.heartbeatAt, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(redis.writes.map(item => item.key), [
    "sportsbook:internal-model:status:v1",
    "sportsbook:internal-model:heartbeat:v1"
  ]);
  assert.ok(redis.writes.every(item => item.options.EX === 900));
  assert.equal(JSON.parse(redis.writes[0].value).healthy, true);
  assert.equal(redis.writes[1].value, status.heartbeatAt);
});

test("keeps the last successful model healthy while the worker heartbeat remains active", async () => {
  const redis = fakeRedis();
  const status = await writeInternalModelHeartbeat(redis, {
    healthy: false,
    lastCycleHealthy: true,
    completedAt: "2026-12-17T11:40:00.000Z"
  }, {
    now: Date.parse("2026-12-17T12:00:00.000Z"),
    cycleInProgress: false
  });

  assert.equal(status.healthy, true);
  assert.equal(status.cycleInProgress, false);
});

test("never upgrades an unhealthy or missing model cycle to healthy", async () => {
  const redis = fakeRedis();
  const now = Date.parse("2026-12-17T12:00:00.000Z");

  const failed = await writeInternalModelHeartbeat(redis, {
    healthy: false,
    completedAt: "2026-12-17T11:59:00.000Z"
  }, { now, cycleInProgress: true });
  const missing = await writeInternalModelHeartbeat(redis, null, {
    now,
    cycleInProgress: true
  });

  assert.equal(failed.healthy, false);
  assert.equal(missing.healthy, false);
});

test("recovers a previously successful legacy status while the next cycle is active", async () => {
  const redis = fakeRedis();
  const status = await writeInternalModelHeartbeat(redis, {
    healthy: false,
    completedAt: "2026-12-17T11:25:00.000Z",
    published: { markets: 500, failed: 0 }
  }, {
    now: Date.parse("2026-12-17T12:00:00.000Z"),
    cycleInProgress: true
  });

  assert.equal(status.healthy, true);
  assert.equal(status.lastCycleHealthy, true);
});

test("recovers healthy model status from fresh persisted model markets when Redis status expired", async () => {
  const { recoverInternalModelStatus } = await import("../src/sportsbook-next/internal-model-heartbeat.js");
  const recovered = recoverInternalModelStatus({
    fresh_markets: 42,
    last_updated_at: "2026-12-17T12:10:00.000Z"
  });
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.lastCycleHealthy, true);
  assert.equal(recovered.published.markets, 42);
  assert.equal(recovered.published.failed, 0);
  assert.equal(recoverInternalModelStatus({ fresh_markets: 0, last_updated_at: "2026-12-17T12:10:00.000Z" }), null);
});
