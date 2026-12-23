import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import {
  getSoccerV4QuotaUsage,
  reserveSoccerV4Call,
  __soccerQuota
} from "../src/sportsbook-next/soccer-v4-quota.js";

const redisUrl = process.env.REDIS_URL;
const keys = [__soccerQuota.CALLS_KEY, __soccerQuota.BASELINE_KEY];
const config = {
  initialCallsUsed30Days: 0,
  maxCallsPer30Days: 500,
  resultsReserveCallsPer30Days: 200
};

test("Soccer v4 Redis Lua protects 200 calls for shared live timeline and verified results", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const now = Date.now();
  try {
    await redis.del(keys);
    for (let index = 0; index < 300; index += 1) {
      await reserveSoccerV4Call(redis, config, now + index, {
        purpose: "schedule_sync"
      });
    }
    const beforeCritical = await getSoccerV4QuotaUsage(redis, config, now + 301);
    assert.equal(beforeCritical.used, 300);
    assert.equal(beforeCritical.remaining, 200);

    await assert.rejects(
      reserveSoccerV4Call(redis, config, now + 302, { purpose: "schedule_sync" }),
      error => error.code === "SOCCER_V4_30_DAY_QUOTA_EXHAUSTED" &&
        error.quotaPurpose === "schedule_sync" &&
        error.quotaUsed === 300
    );

    // Live timeline and verified results intentionally share this one protected class.
    for (let index = 0; index < 200; index += 1) {
      await reserveSoccerV4Call(redis, config, now + 303 + index, {
        purpose: "critical_live_settlement"
      });
    }
    const exhausted = await getSoccerV4QuotaUsage(redis, config, now + 504);
    assert.equal(exhausted.used, 500);
    assert.equal(exhausted.remaining, 0);
    await assert.rejects(
      reserveSoccerV4Call(redis, config, now + 505, {
        purpose: "critical_live_settlement"
      }),
      error => error.code === "SOCCER_V4_30_DAY_QUOTA_EXHAUSTED" &&
        error.quotaPurpose === "critical_live_settlement" &&
        error.quotaUsed === 500
    );
  } finally {
    await redis.del(keys).catch(() => {});
    await redis.quit();
  }
});

test("Soccer v4 historical bulk respects the larger configured headroom floor", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const now = Date.now();
  try {
    await redis.del(keys);
    const historicalConfig = {
      ...config,
      resultsReserveCallsPer30Days: 200
    };
    for (let index = 0; index < 250; index += 1) {
      await reserveSoccerV4Call(redis, historicalConfig, now + index, {
        purpose: "historical_bulk",
        minimumRemaining: 250
      });
    }
    const usage = await getSoccerV4QuotaUsage(redis, historicalConfig, now + 251);
    assert.equal(usage.used, 250);
    assert.equal(usage.remaining, 250);
    await assert.rejects(
      reserveSoccerV4Call(redis, historicalConfig, now + 252, {
        purpose: "historical_bulk",
        minimumRemaining: 250
      }),
      error => error.code === "SOCCER_V4_30_DAY_QUOTA_EXHAUSTED" &&
        error.quotaPurpose === "historical_bulk" &&
        error.quotaUsed === 250
    );
  } finally {
    await redis.del(keys).catch(() => {});
    await redis.quit();
  }
});
