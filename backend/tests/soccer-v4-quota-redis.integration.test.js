import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { getSoccerV4QuotaUsage, __soccerQuota } from "../src/sportsbook-next/soccer-v4-quota.js";

const redisUrl = process.env.REDIS_URL;
const cacheKey = __soccerQuota.USAGE_CACHE_KEY;
const config = {
  initialCallsUsed30Days: 499,
  maxCallsPer30Days: 500,
  resultsReserveCallsPer30Days: 200
};

test("Soccer v4 empty Redis cache never initializes quota from environment baseline", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  try {
    await redis.del(cacheKey);
    await assert.rejects(
      getSoccerV4QuotaUsage(redis, config),
      /SOCCER_V4_QUOTA_CACHE_UNAVAILABLE/
    );
    assert.equal(await redis.exists(cacheKey), 0);
  } finally {
    await redis.del(cacheKey).catch(() => {});
    await redis.quit();
  }
});

test("Soccer v4 Redis usage cache accepts only PostgreSQL-derived values", {
  skip: !redisUrl
}, async () => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  try {
    await redis.set(cacheKey, JSON.stringify({
      source: "postgresql", usedCalls: 300, quotaLimit: 500
    }));
    const usage = await getSoccerV4QuotaUsage(redis, config);
    assert.deepEqual(usage, { used: 300, limit: 500, remaining: 200 });
    await redis.set(cacheKey, JSON.stringify({
      source: "environment", usedCalls: 499, quotaLimit: 500
    }));
    await assert.rejects(
      getSoccerV4QuotaUsage(redis, config),
      /SOCCER_V4_QUOTA_CACHE_INVALID/
    );
  } finally {
    await redis.del(cacheKey).catch(() => {});
    await redis.quit();
  }
});
