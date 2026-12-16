import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createClient } from "redis";
import {
  reserveRegularV1Call,
  getRegularV1QuotaUsage,
  __regularV1Quota
} from "../src/sportsbook-next/regular-v1-quota.js";
import {
  reserveSportradarCall,
  getSportradarQuotaUsage,
  __quota,
  __qps
} from "../src/sportsbook-next/quota.js";

const redisUrl = process.env.REDIS_URL;

test("Prematch v2 worker preserves ticket-time reserve against unclassified global monthly usage", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const keys = [__quota.KEY, __quota.BASELINE_KEY, __quota.WORKER_KEY, __quota.BET_KEY];
  const config = {
    initialCallsUsed30Days: 50,
    maxCallsPer30Days: 800,
    maxCallsPerHour: 0,
    betRevalidationCallsPer30Days: 90
  };
  const now = Date.now();
  try {
    await redis.del(keys);
    const globalEntries = Array.from({ length: 713 }, (_, i) => ({
      score: now - 10_000 + i,
      value: `global-${i}`
    }));
    const workerEntries = Array.from({ length: 307 }, (_, i) => ({
      score: now - 10_000 + i,
      value: `worker-${i}`
    }));
    const betEntries = Array.from({ length: 3 }, (_, i) => ({
      score: now - 10_000 + i,
      value: `bet-${i}`
    }));
    await redis.zAdd(__quota.KEY, globalEntries);
    await redis.zAdd(__quota.WORKER_KEY, workerEntries);
    await redis.zAdd(__quota.BET_KEY, betEntries);

    await assert.rejects(
      reserveSportradarCall(redis, config, now + 1, { purpose: "worker" }),
      error => error.code === "SPORTRADAR_30_DAY_QUOTA_EXHAUSTED" &&
        error.quotaScope === "30_days_total_bet_reserve" &&
        error.quotaUsed === 763 &&
        error.quotaLimit === 800
    );

    await reserveSportradarCall(redis, config, now + 2, { purpose: "bet" });
    const usage = await getSportradarQuotaUsage(redis, config, now + 3);
    assert.equal(usage.monthlyRemaining, 36);
    assert.equal(usage.workerRemaining, 403);
    assert.equal(usage.betRevalidationRemaining, 86);
  } finally {
    await redis.del(keys).catch(() => {});
    await redis.quit();
  }
});

test("Regular v1 quota Lua enforces independent worker and ticket caps in real Redis", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const keys = [
    __regularV1Quota.ALL_KEY,
    __regularV1Quota.BASELINE_KEY,
    __regularV1Quota.WORKER_KEY,
    __regularV1Quota.BET_KEY
  ];
  const config = {
    initialCallsUsed30Days: 30,
    providerQuotaPer30Days: 1000,
    managedBudgetPer30Days: 800,
    workerCallsLimitPer30Days: 480,
    betRevalidationCallsPer30Days: 160
  };
  const now = Date.now();

  try {
    await redis.del(keys);
    for (let i = 0; i < config.workerCallsLimitPer30Days; i += 1) {
      await reserveRegularV1Call(redis, config, now + i, { purpose: "worker" });
    }
    await assert.rejects(
      reserveRegularV1Call(redis, config, now + 481, { purpose: "worker" }),
      error => error.quotaScope === "worker_internal_30_days" &&
        error.quotaUsed === config.workerCallsLimitPer30Days
    );

    for (let i = 0; i < config.betRevalidationCallsPer30Days; i += 1) {
      await reserveRegularV1Call(redis, config, now + 500 + i, { purpose: "bet" });
    }
    await assert.rejects(
      reserveRegularV1Call(redis, config, now + 700, { purpose: "bet" }),
      error => error.quotaScope === "bet_revalidation_30_days" &&
        error.quotaUsed === config.betRevalidationCallsPer30Days
    );

    const usage = await getRegularV1QuotaUsage(redis, config, now + 1000);
    assert.equal(usage.used, 670);
    assert.equal(usage.managedUsed, 640);
    assert.equal(usage.workerUsed, 480);
    assert.equal(usage.betUsed, 160);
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
