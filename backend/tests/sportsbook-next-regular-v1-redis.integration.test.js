import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createClient } from "redis";
import {
  reserveRegularV1Call,
  getRegularV1QuotaUsage,
  __regularV1Quota
} from "../src/sportsbook-next/regular-v1-quota.js";
import { __qps } from "../src/sportsbook-next/quota.js";

const redisUrl = process.env.REDIS_URL;

test("Regular v1 quota Lua enforces worker cap and safety headroom in real Redis", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const keys = [
    __regularV1Quota.ALL_KEY,
    __regularV1Quota.BASELINE_KEY,
    __regularV1Quota.WORKER_KEY,
  ];
  const config = {
    initialCallsUsed30Days: 30,
    initialManagedCallsUsed30Days: 0,
    initialWorkerCallsUsed30Days: 0,
    providerQuotaPer30Days: 1000,
    managedBudgetPer30Days: 800,
    workerCallsLimitPer30Days: 480
  };
  const now = Date.now();

  try {
    await redis.del(keys);
    for (let i = 0; i < config.workerCallsLimitPer30Days; i += 1) {
      await reserveRegularV1Call(redis, config, now + i);
    }
    await assert.rejects(
      reserveRegularV1Call(redis, config, now + 481),
      error => error.quotaScope === "worker_internal_30_days" &&
        error.quotaUsed === config.workerCallsLimitPer30Days
    );

    const usage = await getRegularV1QuotaUsage(redis, config, now + 1000);
    assert.equal(usage.used, 510);
    assert.equal(usage.managedUsed, 480);
    assert.equal(usage.workerUsed, 480);
    assert.equal(usage.managedRemaining, 320);
    assert.equal(usage.workerRemaining, 0);
  } finally {
    await redis.del(keys).catch(() => {});
    await redis.quit();
  }
});

test("Regular v1 quota Lua restores provider, managed, and worker baselines after Redis starts empty", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const keys = [
    __regularV1Quota.ALL_KEY,
    __regularV1Quota.BASELINE_KEY,
    __regularV1Quota.WORKER_KEY,
  ];
  const config = {
    initialCallsUsed30Days: 30,
    initialManagedCallsUsed30Days: 10,
    initialWorkerCallsUsed30Days: 20,
    providerQuotaPer30Days: 1000,
    managedBudgetPer30Days: 800,
    workerCallsLimitPer30Days: 480
  };
  const now = Date.now();
  try {
    await redis.del(keys);
    const initial = await getRegularV1QuotaUsage(redis, config, now);
    assert.equal(initial.used, 30);
    assert.equal(initial.managedUsed, 10);
    assert.equal(initial.workerUsed, 20);
    await reserveRegularV1Call(redis, config, now + 1);
    const after = await getRegularV1QuotaUsage(redis, config, now + 2);
    assert.equal(after.used, 31);
    assert.equal(after.managedUsed, 11);
    assert.equal(after.workerUsed, 21);
  } finally {
    await redis.del(keys).catch(() => {});
    await redis.quit();
  }
});

test("all Sportradar products share one atomic Redis request slot and 429 cooldown", {
  skip: !redisUrl
}, async () => {
  const redisA = createClient({ url: redisUrl });
  const redisB = createClient({ url: redisUrl });
  await Promise.all([redisA.connect(), redisB.connect()]);
  const suffix = randomUUID();
  const nextKey = `gasterus:test:sportradar:qps-next:${suffix}`;
  const cooldownKey = `gasterus:test:sportradar:qps-cooldown:${suffix}`;
  const reserve = () => redisA.eval(__qps.QPS_RESERVE_SCRIPT, {
    keys: [nextKey, cooldownKey],
    arguments: [String(__qps.QPS_INTERVAL_MS)]
  });
  try {
    const results = await Promise.all([
      reserve(),
      redisB.eval(__qps.QPS_RESERVE_SCRIPT, {
        keys: [nextKey, cooldownKey],
        arguments: [String(__qps.QPS_INTERVAL_MS)]
      })
    ]);
    const waits = results.map(Number).sort((a, b) => a - b);
    assert.equal(waits[0], 0);
    assert.ok(waits[1] >= 1000, `second concurrent provider request must wait at least 1 second; received ${waits[1]}ms`);

    await redisA.set(cooldownKey, "1", { PX: 2500 });
    const cooledDown = Number(await reserve());
    assert.ok(cooledDown >= 2000, `429 cooldown must block all provider products; received ${cooledDown}ms`);
  } finally {
    await Promise.all([
      redisA.del([nextKey, cooldownKey]).catch(() => {}),
      redisA.quit(),
      redisB.quit()
    ]);
  }
});
