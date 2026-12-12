import test from "node:test";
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
  __quota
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
