import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { __qps } from "../src/sportsbook-next/quota.js";

const redisUrl = process.env.REDIS_URL;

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
