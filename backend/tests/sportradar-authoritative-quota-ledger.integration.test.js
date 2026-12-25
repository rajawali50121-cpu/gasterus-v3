import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createClient } from "redis";
import { createAuthoritativeQuotaLedger } from "../src/sportsbook-next/authoritative-quota-ledger.js";

const enabled = process.env.SPORTRADAR_QUOTA_LEDGER_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL) && Boolean(process.env.REDIS_URL);

test("PostgreSQL authoritative Sportradar quota ledger: concurrency and state-loss gates", {
  skip: !enabled,
  timeout: 120_000
}, async t => {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 25,
    connectionTimeoutMillis: 5_000,
    application_name: "gasterus-sportradar-quota-ledger-integration"
  });
  const redis = createClient({ url: process.env.REDIS_URL });
  redis.on("error", () => {});
  await redis.connect();
  const ledger = createAuthoritativeQuotaLedger({
    pool,
    cache: { set: (...args) => redis.set(...args) }
  });
  const accountKeys = [];
  const makeAccount = async ({ quotaLimit = 100, safetyFloor = 0, bootstrapped = true, baselineCalls = 0 } = {}) => {
    const accountKey = "ci:" + randomUUID();
    accountKeys.push(accountKey);
    await pool.query(
      `INSERT INTO public.sportradar_quota_accounts
         (account_key,provider_product,budget_scope,quota_limit,safety_floor,is_bootstrapped)
       VALUES ($1,'SOCCER_V4','PROVIDER',$2,$3,FALSE)`,
      [accountKey, quotaLimit, safetyFloor]
    );
    if (bootstrapped) {
      await ledger.bootstrapAccount({
        accountKey,
        baselineCalls,
        capturedAt: new Date(),
        evidenceNote: "Synthetic CI bootstrap fixture; not provider account data.",
        createdBy: "github-actions"
      });
    }
    return accountKey;
  };
  const reserve = (accountKey, key, purpose = "routine", callsReserved = 1, service = ledger) =>
    service.reserve({
      budgets: [{ accountKey }],
      idempotencyKey: key,
      purpose,
      callsReserved
    });

  try {
    await t.test("1. 100 independent workers compete for 10 PostgreSQL slots", async () => {
      const accountKey = await makeAccount({ quotaLimit: 10 });
      let releaseBarrier;
      const barrier = new Promise(resolve => { releaseBarrier = resolve; });
      const workers = Array.from({ length: 100 }, (_, index) => (async () => {
        await barrier;
        return reserve(accountKey, "parallel-worker-" + index).then(
          value => ({ ok: true, value }),
          error => ({ ok: false, code: error.code })
        );
      })());
      releaseBarrier();
      const results = await Promise.all(workers);
      assert.equal(results.filter(item => item.ok).length, 10);
      assert.equal(results.filter(item => item.code === "SPORTRADAR_QUOTA_EXHAUSTED").length, 90);
      const count = await pool.query(
        "SELECT COALESCE(SUM(calls_reserved),0)::bigint AS used FROM public.sportradar_quota_reservations WHERE account_key=$1",
        [accountKey]
      );
      assert.equal(Number(count.rows[0].used), 10);
    });

    await t.test("2. concurrent retries with the same idempotency key reserve only once", async () => {
      const accountKey = await makeAccount({ quotaLimit: 20 });
      const key = "same-idempotency-" + randomUUID();
      const results = await Promise.all([
        reserve(accountKey, key),
        reserve(accountKey, key)
      ]);
      assert.equal(results.filter(item => item.duplicate === false).length, 1);
      assert.equal(results.filter(item => item.duplicate === true).length, 1);
      const count = await pool.query(
        "SELECT count(*)::integer AS rows FROM public.sportradar_quota_reservations WHERE account_key=$1 AND idempotency_key=$2",
        [accountKey, key]
      );
      assert.equal(count.rows[0].rows, 1);
    });

    await t.test("3. deleting the Redis cache does not reset PostgreSQL usage", async () => {
      const accountKey = await makeAccount({ quotaLimit: 5 });
      const cacheKey = "sportradar:quota-ledger:" + accountKey + ":usage";
      await reserve(accountKey, "state-loss-before-" + randomUUID());
      assert.equal(await redis.exists(cacheKey), 1);
      await redis.del(cacheKey);
      assert.equal(await redis.exists(cacheKey), 0);
      await reserve(accountKey, "state-loss-after-" + randomUUID());
      const count = await pool.query(
        "SELECT COALESCE(SUM(calls_reserved),0)::bigint AS used FROM public.sportradar_quota_reservations WHERE account_key=$1",
        [accountKey]
      );
      assert.equal(Number(count.rows[0].used), 2);
    });

    await t.test("4. unavailable PostgreSQL rejects the reservation fail-closed", async () => {
      const unavailablePool = new pg.Pool({
        connectionString: "postgres://postgres:postgres@127.0.0.1:1/gasterus_unavailable",
        max: 2,
        connectionTimeoutMillis: 250
      });
      try {
        const unavailableLedger = createAuthoritativeQuotaLedger({ pool: unavailablePool });
        await assert.rejects(
          unavailableLedger.reserve({
            budgets: [{ accountKey: "missing-account" }],
            idempotencyKey: "database-unavailable-" + randomUUID(),
            purpose: "routine"
          }),
          error => error.code === "SPORTRADAR_QUOTA_DATABASE_UNAVAILABLE"
        );
      } finally {
        await unavailablePool.end();
      }
    });

    await t.test("5. missing bootstrap rejects reservations", async () => {
      const accountKey = await makeAccount({ quotaLimit: 10, bootstrapped: false });
      await assert.rejects(
        reserve(accountKey, "bootstrap-required-" + randomUUID()),
        error => error.code === "SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED"
      );
      const count = await pool.query(
        "SELECT count(*)::integer AS rows FROM public.sportradar_quota_reservations WHERE account_key=$1",
        [accountKey]
      );
      assert.equal(count.rows[0].rows, 0);
    });

    await t.test("6. routine reservations preserve the safety floor; critical may consume it", async () => {
      const accountKey = await makeAccount({ quotaLimit: 10, safetyFloor: 2, baselineCalls: 8 });
      await assert.rejects(
        reserve(accountKey, "routine-floor-" + randomUUID(), "routine"),
        error => error.code === "SPORTRADAR_QUOTA_SAFETY_FLOOR"
      );
      const critical = await reserve(
        accountKey, "critical-floor-" + randomUUID(), "critical_live_settlement"
      );
      assert.equal(critical.duplicate, false);
      assert.equal(Number(critical.usage[0].usedCalls), 9);
    });

    await t.test("7. a worker crash after reservation still consumes quota", async () => {
      const accountKey = await makeAccount({ quotaLimit: 1 });
      const first = await reserve(accountKey, "crash-after-reserve-" + randomUUID());
      assert.equal(first.reservations[0].status, "RESERVED");
      await assert.rejects(
        reserve(accountKey, "after-crash-" + randomUUID()),
        error => error.code === "SPORTRADAR_QUOTA_EXHAUSTED"
      );
      const row = await pool.query(
        "SELECT status,calls_reserved FROM public.sportradar_quota_reservations WHERE id=$1",
        [first.reservations[0].id]
      );
      assert.equal(row.rows[0].status, "RESERVED");
      assert.equal(Number(row.rows[0].calls_reserved), 1);
    });

    await t.test("8. two concurrent bootstrap processes create exactly one baseline", async () => {
      const accountKey = await makeAccount({ quotaLimit: 20, bootstrapped: false });
      const input = {
        accountKey,
        baselineCalls: 3,
        capturedAt: new Date(),
        evidenceNote: "Synthetic concurrent bootstrap fixture; not provider data.",
        createdBy: "github-actions"
      };
      const outcomes = await Promise.allSettled([
        ledger.bootstrapAccount(input),
        ledger.bootstrapAccount(input)
      ]);
      assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
      assert.equal(outcomes.filter(item =>
        item.status === "rejected" && item.reason.code === "SPORTRADAR_QUOTA_ALREADY_BOOTSTRAPPED"
      ).length, 1);
      const count = await pool.query(
        "SELECT count(*)::integer AS rows FROM public.sportradar_quota_bootstraps WHERE account_key=$1",
        [accountKey]
      );
      assert.equal(count.rows[0].rows, 1);
    });
  } finally {
    // CI owns a disposable PostgreSQL service; append-only fixtures are left in it.
    await redis.quit();
    await pool.end();
  }
});
