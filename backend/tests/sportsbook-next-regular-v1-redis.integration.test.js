import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import {
  reserveRegularV1Call,
  getRegularV1QuotaUsage,
  __regularV1Quota
} from "../src/sportsbook-next/regular-v1-quota.js";

const redisUrl = process.env.REDIS_URL;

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
