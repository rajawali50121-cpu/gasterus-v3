import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createClient } from "redis";
import { createAuthoritativeQuotaLedger } from "../src/sportsbook-next/authoritative-quota-ledger.js";
import { createQuotaLedgerHooks } from "../src/sportsbook-next/quota-ledger-client.js";
import { SoccerV4Client } from "../src/sportsbook-next/soccer-v4-client.js";
import { SportradarClient } from "../src/sportsbook-next/sportradar-client.js";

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
  const makeAccount = async ({ quotaLimit = 100, safetyFloor = 0, bootstrapped = true, baselineCalls = 0, providerProduct = "SOCCER_V4", budgetScope = "PROVIDER" } = {}) => {
    const accountKey = "ci:" + randomUUID();
    accountKeys.push(accountKey);
    await pool.query(
      `INSERT INTO public.sportradar_quota_accounts
         (account_key,provider_product,budget_scope,quota_limit,safety_floor,is_bootstrapped)
       VALUES ($1,$2,$3,$4,$5,FALSE)`,
      [accountKey, providerProduct, budgetScope, quotaLimit, safetyFloor]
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

    await t.test("6. only result-sync reservations may consume the safety floor", async () => {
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
      await assert.rejects(
        reserve(accountKey, "timeline-cannot-use-results-floor-" + randomUUID(), "schedule_sync"),
        error => error.code === "SPORTRADAR_QUOTA_SAFETY_FLOOR"
      );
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
    await t.test("9. Soccer v4 worker HTTP boundary blocks requests without bootstrap", async () => {
      const accountKey = await makeAccount({ quotaLimit: 10, bootstrapped: false });
      const hooks = createQuotaLedgerHooks({ ledger, budgets: [{ accountKey }] });
      let fetchCalls = 0;
      const client = new SoccerV4Client({
        baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-cycle-missing-bootstrap",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.getDailySchedules("2026-12-25"),
        error => error.code === "SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED"
      );
      assert.equal(fetchCalls, 0);
    });

    await t.test("10. Soccer v4 worker HTTP boundary blocks requests at quota exhaustion", async () => {
      const accountKey = await makeAccount({ quotaLimit: 1, baselineCalls: 1 });
      const hooks = createQuotaLedgerHooks({ ledger, budgets: [{ accountKey }] });
      let fetchCalls = 0;
      const client = new SoccerV4Client({
        baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-cycle-quota-exhausted",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.getDailySchedules("2026-12-25"),
        error => error.code === "SPORTRADAR_QUOTA_EXHAUSTED"
      );
      assert.equal(fetchCalls, 0);
    });

    await t.test("11. Regular v1 worker reserves provider, managed, and worker budgets before HTTP", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20, providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", regularBaseUrl: "https://api.sportradar.com/oddscomparison-rowt1/en/eu",
        requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-cycle",
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ sport_events: [] }), {
            status: 200, headers: { "content-type": "application/json" }
          });
        }
      });
      const result = await client.request("https://api.sportradar.com/oddscomparison-rowt1/en/eu",
        "sports/sr:sport:1/2026-12-25/schedule", { start: 0, limit: 99 });
      assert.deepEqual(result.body.sport_events, []);
      assert.equal(fetchCalls, 1);
      for (const budget of budgets) {
        const row = await pool.query(
          "SELECT status,http_status FROM public.sportradar_quota_reservations WHERE account_key=$1",
          [budget.accountKey]
        );
        assert.equal(row.rowCount, 1);
        assert.equal(row.rows[0].status, "COMPLETED");
        assert.equal(row.rows[0].http_status, 200);
      }
    });

    await t.test("12. HTTP failure remains charged and deterministic retry cannot send twice", async () => {
      const accountKey = await makeAccount({ quotaLimit: 10 });
      const hooks = createQuotaLedgerHooks({ ledger, budgets: [{ accountKey }] });
      let fetchCalls = 0;
      const client = new SoccerV4Client({
        baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-stable-retry-cycle",
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("unavailable", { status: 503 });
        }
      });
      await assert.rejects(client.getDailySchedules("2026-12-25"),
        error => error.code === "SOCCER_V4_HTTP_503");
      await assert.rejects(client.getDailySchedules("2026-12-25"),
        error => error.code === "SPORTRADAR_QUOTA_DUPLICATE_REQUEST");
      assert.equal(fetchCalls, 1);
      const row = await pool.query(
        "SELECT status,http_status,calls_reserved FROM public.sportradar_quota_reservations WHERE account_key=$1",
        [accountKey]
      );
      assert.equal(row.rowCount, 1);
      assert.equal(row.rows[0].status, "HTTP_FAILED");
      assert.equal(row.rows[0].http_status, 503);
      assert.equal(Number(row.rows[0].calls_reserved), 1);
    });

    await t.test("13. unavailable PostgreSQL blocks Regular v1 before any HTTP request", async () => {
      const unavailablePool = new pg.Pool({
        connectionString: "postgres://postgres:postgres@127.0.0.1:1/gasterus_unavailable",
        max: 2, connectionTimeoutMillis: 250
      });
      let fetchCalls = 0;
      try {
        const unavailableLedger = createAuthoritativeQuotaLedger({ pool: unavailablePool });
        const budgets = [
          { accountKey: "ci:regular-provider-unavailable" },
          { accountKey: "ci:regular-managed-unavailable" },
          { accountKey: "ci:regular-worker-unavailable" }
        ];
        const hooks = createQuotaLedgerHooks({ ledger: unavailableLedger, budgets });
        const client = new SportradarClient({
          apiKey: "synthetic-test-key", regularBaseUrl: "https://example.invalid",
          requestTimeoutMs: 1000
        }, {
          ...hooks, requireQuota: true, cycleId: "ci-db-unavailable",
          fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
        });
        await assert.rejects(
          client.request("https://example.invalid", "probe"),
          error => error.code === "SPORTRADAR_QUOTA_DATABASE_UNAVAILABLE"
        );
        assert.equal(fetchCalls, 0);
      } finally {
        await unavailablePool.end();
      }
    });

    await t.test("14. Regular v1 worker blocks HTTP when any required bootstrap is missing", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20, bootstrapped: false,
            providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", regularBaseUrl: "https://example.invalid",
        requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-bootstrap-missing",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.request("https://example.invalid", "schedule"),
        error => error.code === "SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED"
      );
      assert.equal(fetchCalls, 0);
    });

    await t.test("15. Regular v1 worker blocks HTTP when a managed sub-budget is exhausted", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20,
            baselineCalls: budgetScope === "MANAGED" ? 20 : 0,
            providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", regularBaseUrl: "https://example.invalid",
        requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-budget-exhausted",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.request("https://example.invalid", "schedule"),
        error => error.code === "SPORTRADAR_QUOTA_EXHAUSTED"
      );
      assert.equal(fetchCalls, 0);
    });

    await t.test("16. all five Soccer v4 JSON endpoint methods reserve and record outcomes", async () => {
      const accountKey = await makeAccount({ quotaLimit: 20 });
      const hooks = createQuotaLedgerHooks({ ledger, budgets: [{ accountKey }] });
      let fetchCalls = 0;
      const client = new SoccerV4Client({
        baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-all-soccer-json-methods",
        fetchImpl: async url => {
          fetchCalls += 1;
          const path = new URL(String(url)).pathname;
          const collection = path.includes("timelines_delta") ? "sport_event_timeline_deltas"
            : path.includes("/timelines") ? "sport_event_timelines"
              : path.endsWith("/schedules.json") ? "schedules" : "summaries";
          return new Response(JSON.stringify({ [collection]: [] }), {
            status: 200, headers: { "content-type": "application/json" }
          });
        }
      });
      await client.getDailySummaries("2026-12-25");
      await client.getSeasonSummaries("sr:season:12345");
      await client.getDailySchedules("2026-12-25");
      await client.getLiveTimelines();
      await client.getLiveTimelinesDelta();
      assert.equal(fetchCalls, 5);
      const rows = await pool.query(
        "SELECT status,http_status FROM public.sportradar_quota_reservations WHERE account_key=$1 ORDER BY created_at",
        [accountKey]
      );
      assert.equal(rows.rowCount, 5);
      assert.ok(rows.rows.every(row => row.status === "COMPLETED" && row.http_status === 200));
    });

    await t.test("17. Regular v1 XML probe reserves all three PostgreSQL budgets", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20, providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", regularBaseUrl: "https://example.invalid",
        requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-xml-cycle",
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("<sport_events/>", {
            status: 200, headers: { "content-type": "application/xml" }
          });
        }
      });
      const result = await client.requestXmlProbe("https://example.invalid", "sports/sr:sport:1/2026-12-25/schedule", {
        start: 0, limit: 99
      });
      assert.equal(result.body, "<sport_events/>");
      assert.equal(fetchCalls, 1);
      for (const budget of budgets) {
        const row = await pool.query(
          "SELECT status,http_status FROM public.sportradar_quota_reservations WHERE account_key=$1",
          [budget.accountKey]
        );
        assert.equal(row.rowCount, 1);
        assert.equal(row.rows[0].status, "COMPLETED");
        assert.equal(row.rows[0].http_status, 200);
      }
    });

    await t.test("14. all Soccer v4 HTTP methods reserve and record outcomes", async () => {
      const accountKey = await makeAccount({ quotaLimit: 20 });
      const hooks = createQuotaLedgerHooks({ ledger, budgets: [{ accountKey }] });
      let fetchCalls = 0;
      const client = new SoccerV4Client({
        baseUrl: "https://api.sportradar.com/soccer/trial/v4/en",
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-all-soccer-json-methods",
        fetchImpl: async url => {
          fetchCalls += 1;
          const path = new URL(String(url)).pathname;
          const collection = path.includes("timelines_delta") ? "sport_event_timeline_deltas"
            : path.includes("/timelines") ? "sport_event_timelines"
              : path.endsWith("/schedules.json") ? "schedules" : "summaries";
          return new Response(JSON.stringify({ [collection]: [] }), {
            status: 200, headers: { "content-type": "application/json" }
          });
        }
      });
      await client.getDailySummaries("2026-12-25");
      await client.getSeasonSummaries("sr:season:12345");
      await client.getDailySchedules("2026-12-25");
      await client.getLiveTimelines();
      await client.getLiveTimelinesDelta();
      assert.equal(fetchCalls, 5);
      const rows = await pool.query(
        "SELECT status,http_status FROM public.sportradar_quota_reservations WHERE account_key=$1 ORDER BY created_at",
        [accountKey]
      );
      assert.equal(rows.rowCount, 5);
      assert.ok(rows.rows.every(row => row.status === "COMPLETED" && row.http_status === 200));
    });

    await t.test("15. Regular v1 XML probe reserves all three PostgreSQL budgets", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20, providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", regularBaseUrl: "https://example.invalid",
        requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-xml-cycle",
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("<sport_events/>", {
            status: 200, headers: { "content-type": "application/xml" }
          });
        }
      });
      const result = await client.requestXmlProbe("https://example.invalid", "sports/sr:sport:1/2026-12-25/schedule", {
        start: 0, limit: 99
      });
      assert.equal(result.body, "<sport_events/>");
      assert.equal(fetchCalls, 1);
      for (const budget of budgets) {
        const row = await pool.query(
          "SELECT status,http_status FROM public.sportradar_quota_reservations WHERE account_key=$1",
          [budget.accountKey]
        );
        assert.equal(row.rowCount, 1);
        assert.equal(row.rows[0].status, "COMPLETED");
        assert.equal(row.rows[0].http_status, 200);
      }
    });

    await t.test("16. Regular v1 HTTP boundary blocks all requests until all three budgets are bootstrapped", async () => {
      const budgets = [];
      for (const budgetScope of ["PROVIDER", "MANAGED", "WORKER"]) {
        budgets.push({
          accountKey: await makeAccount({
            quotaLimit: 20, bootstrapped: false,
            providerProduct: "REGULAR_V1", budgetScope
          })
        });
      }
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-missing-bootstrap",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.request("https://example.invalid", "sports/sr:sport:1/2026-12-25/schedule"),
        error => error.code === "SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED"
      );
      assert.equal(fetchCalls, 0);
      for (const budget of budgets) {
        const row = await pool.query(
          "SELECT count(*)::integer AS rows FROM public.sportradar_quota_reservations WHERE account_key=$1",
          [budget.accountKey]
        );
        assert.equal(row.rows[0].rows, 0);
      }
    });

    await t.test("17. Regular v1 managed safety floor rejects atomically before HTTP", async () => {
      const budgets = [];
      budgets.push({ accountKey: await makeAccount({
        quotaLimit: 10, providerProduct: "REGULAR_V1", budgetScope: "PROVIDER"
      }) });
      budgets.push({ accountKey: await makeAccount({
        quotaLimit: 2, safetyFloor: 2, providerProduct: "REGULAR_V1", budgetScope: "MANAGED"
      }) });
      budgets.push({ accountKey: await makeAccount({
        quotaLimit: 10, providerProduct: "REGULAR_V1", budgetScope: "WORKER"
      }) });
      const hooks = createQuotaLedgerHooks({ ledger, budgets });
      let fetchCalls = 0;
      const client = new SportradarClient({
        apiKey: "synthetic-test-key", requestTimeoutMs: 1000
      }, {
        ...hooks, requireQuota: true, cycleId: "ci-regular-managed-floor",
        fetchImpl: async () => { fetchCalls += 1; throw new Error("unexpected provider fetch"); }
      });
      await assert.rejects(
        client.request("https://example.invalid", "sports/sr:sport:1/2026-12-25/schedule"),
        error => error.code === "SPORTRADAR_QUOTA_SAFETY_FLOOR"
      );
      assert.equal(fetchCalls, 0);
      for (const budget of budgets) {
        const row = await pool.query(
          "SELECT count(*)::integer AS rows FROM public.sportradar_quota_reservations WHERE account_key=$1",
          [budget.accountKey]
        );
        assert.equal(row.rows[0].rows, 0);
      }
    });

  } finally {
    // CI owns a disposable PostgreSQL service; append-only fixtures are left in it.
    await redis.quit();
    await pool.end();
  }
});
