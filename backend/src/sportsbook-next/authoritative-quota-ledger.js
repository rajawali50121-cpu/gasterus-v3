import { randomUUID } from "node:crypto";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CRITICAL_PURPOSES = new Set(["critical_live_settlement"]);
const ALLOWED_PURPOSES = new Set([
  "critical_live_settlement", "routine", "bulk", "schedule_sync", "historical_bulk"
]);

function quotaError(code, details = {}) {
  const error = new Error(code);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function normalizeDatabaseError(error) {
  if (error?.code && /^08/.test(String(error.code))) {
    return quotaError("SPORTRADAR_QUOTA_DATABASE_UNAVAILABLE", { cause: error });
  }
  if (error?.code === "ECONNREFUSED" || error?.code === "ETIMEDOUT" ||
      error?.code === "ENOTFOUND" || error?.code === "57P01") {
    return quotaError("SPORTRADAR_QUOTA_DATABASE_UNAVAILABLE", { cause: error });
  }
  return error;
}

async function withTransaction({ pool, transaction }, callback) {
  if (typeof transaction === "function") {
    return transaction(callback);
  }
  if (!pool || typeof pool.connect !== "function") {
    throw quotaError("SPORTRADAR_QUOTA_DATABASE_UNAVAILABLE");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '2000ms'");
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function validateBudgetInput({ budgets, idempotencyKey, purpose, callsReserved }) {
  if (!Array.isArray(budgets) || budgets.length < 1 || budgets.length > 3) {
    throw new TypeError("SPORTRADAR_QUOTA_BUDGETS_INVALID");
  }
  if (typeof idempotencyKey !== "string" ||
      idempotencyKey.length < 8 || idempotencyKey.length > 200) {
    throw new TypeError("SPORTRADAR_QUOTA_IDEMPOTENCY_KEY_INVALID");
  }
  if (!ALLOWED_PURPOSES.has(purpose)) {
    throw new TypeError("SPORTRADAR_QUOTA_PURPOSE_INVALID");
  }
  if (!Number.isSafeInteger(callsReserved) || callsReserved < 1 || callsReserved > 1000) {
    throw new TypeError("SPORTRADAR_QUOTA_CALL_COUNT_INVALID");
  }
  const keys = budgets.map(item => item?.accountKey);
  if (keys.some(key => typeof key !== "string" || key.length < 3 || key.length > 160) ||
      new Set(keys).size !== keys.length) {
    throw new TypeError("SPORTRADAR_QUOTA_ACCOUNT_KEYS_INVALID");
  }
  return [...budgets].sort((a, b) => a.accountKey.localeCompare(b.accountKey));
}

async function cacheCommittedUsage(cache, accountKey, usedCalls, quotaLimit) {
  if (!cache || typeof cache.set !== "function") return;
  try {
    await cache.set(
      "sportradar:quota-ledger:" + accountKey + ":usage",
      JSON.stringify({ usedCalls, quotaLimit, source: "postgresql", cachedAt: new Date().toISOString() }),
      { EX: 300 }
    );
  } catch {
    // PostgreSQL has committed; Redis is only a disposable read cache.
  }
}

export function createAuthoritativeQuotaLedger({ pool = null, transaction = null, cache = null } = {}) {
  if (!pool && typeof transaction !== "function") {
    throw new TypeError("SPORTRADAR_QUOTA_DATABASE_DEPENDENCY_REQUIRED");
  }

  async function ensureAccount({ accountKey, providerProduct, budgetScope, quotaLimit, safetyFloor = 0 }) {
    if (typeof accountKey !== "string" || accountKey.length < 3 ||
        !["SOCCER_V4", "REGULAR_V1"].includes(providerProduct) ||
        !["PROVIDER", "MANAGED", "WORKER"].includes(budgetScope) ||
        !Number.isSafeInteger(quotaLimit) || quotaLimit < 1 ||
        !Number.isSafeInteger(safetyFloor) || safetyFloor < 0 || safetyFloor > quotaLimit) {
      throw new TypeError("SPORTRADAR_QUOTA_ACCOUNT_CONFIG_INVALID");
    }
    try {
      return await withTransaction({ pool, transaction }, async client => {
        await client.query(
          `INSERT INTO public.sportradar_quota_accounts
             (account_key,provider_product,budget_scope,quota_limit,safety_floor,is_bootstrapped)
           VALUES ($1,$2,$3,$4,$5,FALSE)
           ON CONFLICT (account_key) DO NOTHING`,
          [accountKey, providerProduct, budgetScope, quotaLimit, safetyFloor]
        );
        const result = await client.query(
          `SELECT account_key,provider_product,budget_scope,quota_limit,safety_floor,is_bootstrapped
           FROM public.sportradar_quota_accounts WHERE account_key=$1 FOR UPDATE`,
          [accountKey]
        );
        if (!result.rowCount) throw quotaError("SPORTRADAR_QUOTA_ACCOUNT_NOT_FOUND");
        const row = result.rows[0];
        if (row.provider_product !== providerProduct || row.budget_scope !== budgetScope ||
            Number(row.quota_limit) !== quotaLimit || Number(row.safety_floor) !== safetyFloor) {
          throw quotaError("SPORTRADAR_QUOTA_ACCOUNT_CONFIG_MISMATCH", { accountKey });
        }
        return {
          accountKey, providerProduct, budgetScope, quotaLimit, safetyFloor,
          isBootstrapped: row.is_bootstrapped === true
        };
      });
    } catch (error) {
      throw normalizeDatabaseError(error);
    }
  }

  async function getUsage({ accountKey }) {
    if (typeof accountKey !== "string" || accountKey.length < 3) {
      throw new TypeError("SPORTRADAR_QUOTA_ACCOUNT_KEY_INVALID");
    }
    try {
      return await withTransaction({ pool, transaction }, async client => {
        const result = await client.query(
          `SELECT a.account_key,a.quota_limit,a.safety_floor,a.is_bootstrapped,
                  b.baseline_calls,b.captured_at,
                  COALESCE(SUM(r.calls_reserved),0)::bigint AS reserved_calls,
                  CASE WHEN b.captured_at + interval '30 days' > now()
                       THEN b.baseline_calls ELSE 0 END AS active_baseline
           FROM public.sportradar_quota_accounts a
           LEFT JOIN public.sportradar_quota_bootstraps b ON b.account_key=a.account_key
           LEFT JOIN public.sportradar_quota_reservations r
             ON r.account_key=a.account_key
            AND r.created_at >= GREATEST(COALESCE(b.captured_at,now()),now()-interval '30 days')
           WHERE a.account_key=$1
           GROUP BY a.account_key,a.quota_limit,a.safety_floor,a.is_bootstrapped,
                    b.baseline_calls,b.captured_at`,
          [accountKey]
        );
        if (!result.rowCount) throw quotaError("SPORTRADAR_QUOTA_ACCOUNT_NOT_FOUND", { accountKey });
        const row = result.rows[0];
        const quotaLimit = Number(row.quota_limit);
        const safetyFloor = Number(row.safety_floor);
        if (row.is_bootstrapped !== true || row.baseline_calls === null) {
          return { accountKey, bootstrapped: false, usedCalls: null, remaining: null, quotaLimit, safetyFloor };
        }
        const baseline = Number(row.active_baseline);
        const usedCalls = baseline + Number(row.reserved_calls);
        if (![quotaLimit,safetyFloor,baseline,usedCalls].every(Number.isSafeInteger) ||
            quotaLimit < 1 || safetyFloor < 0 || usedCalls < 0) {
          throw quotaError("SPORTRADAR_QUOTA_USAGE_INVALID", { accountKey });
        }
        return {
          accountKey, bootstrapped: true, usedCalls,
          remaining: Math.max(0,quotaLimit-usedCalls),
          routineRemaining: Math.max(0,quotaLimit-safetyFloor-usedCalls),
          quotaLimit, safetyFloor
        };
      });
    } catch (error) {
      throw normalizeDatabaseError(error);
    }
  }

  async function bootstrapAccount({
    accountKey, baselineCalls, capturedAt = new Date(), evidenceNote, createdBy
  }) {
    if (typeof accountKey !== "string" || accountKey.length < 3 ||
        !Number.isSafeInteger(baselineCalls) || baselineCalls < 0 ||
        !(capturedAt instanceof Date) || !Number.isFinite(capturedAt.getTime()) ||
        typeof evidenceNote !== "string" || evidenceNote.trim().length < 8 ||
        typeof createdBy !== "string" || !createdBy.trim()) {
      throw new TypeError("SPORTRADAR_QUOTA_BOOTSTRAP_INPUT_INVALID");
    }
    try {
      return await withTransaction({ pool, transaction }, async client => {
        const accountResult = await client.query(
          "SELECT account_key, quota_limit, is_bootstrapped FROM public.sportradar_quota_accounts WHERE account_key=$1 FOR UPDATE",
          [accountKey]
        );
        if (!accountResult.rowCount) throw quotaError("SPORTRADAR_QUOTA_ACCOUNT_NOT_FOUND");
        const account = accountResult.rows[0];
        if (account.is_bootstrapped) throw quotaError("SPORTRADAR_QUOTA_ALREADY_BOOTSTRAPPED");
        if (baselineCalls > Number(account.quota_limit)) {
          throw quotaError("SPORTRADAR_QUOTA_BASELINE_EXCEEDS_LIMIT");
        }
        const clock = await client.query("SELECT now() AS db_now");
        const dbNow = new Date(clock.rows[0].db_now);
        if (capturedAt.getTime() > dbNow.getTime() + 5 * 60 * 1000) {
          throw quotaError("SPORTRADAR_QUOTA_BOOTSTRAP_TIMESTAMP_IN_FUTURE");
        }
        const id = randomUUID();
        await client.query(
          `INSERT INTO public.sportradar_quota_bootstraps
             (id, account_key, baseline_calls, captured_at, evidence_note, created_by)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, accountKey, baselineCalls, capturedAt.toISOString(), evidenceNote.trim(), createdBy.trim()]
        );
        await client.query(
          "UPDATE public.sportradar_quota_accounts SET is_bootstrapped=TRUE, updated_at=now() WHERE account_key=$1",
          [accountKey]
        );
        return { id, accountKey, baselineCalls, capturedAt: capturedAt.toISOString() };
      });
    } catch (error) {
      throw normalizeDatabaseError(error);
    }
  }

  async function reserve({ budgets, idempotencyKey, purpose, callsReserved = 1 }) {
    const normalizedBudgets = validateBudgetInput({ budgets, idempotencyKey, purpose, callsReserved });
    let committed;
    try {
      committed = await withTransaction({ pool, transaction }, async client => {
        const accountKeys = normalizedBudgets.map(item => item.accountKey);
        const locked = await client.query(
          `SELECT account_key, provider_product, budget_scope, quota_limit, safety_floor, is_bootstrapped
           FROM public.sportradar_quota_accounts
           WHERE account_key = ANY($1::text[])
           ORDER BY account_key
           FOR UPDATE`,
          [accountKeys]
        );
        if (locked.rowCount !== normalizedBudgets.length) {
          throw quotaError("SPORTRADAR_QUOTA_ACCOUNT_NOT_FOUND");
        }
        const accounts = new Map(locked.rows.map(row => [row.account_key, row]));

        const existing = await client.query(
          `SELECT id, account_key, idempotency_key, purpose, calls_reserved, status, created_at
           FROM public.sportradar_quota_reservations
           WHERE account_key = ANY($1::text[]) AND idempotency_key=$2
           ORDER BY account_key`,
          [accountKeys, idempotencyKey]
        );
        if (existing.rowCount) {
          if (existing.rowCount !== normalizedBudgets.length ||
              existing.rows.some(row => row.purpose !== purpose ||
                Number(row.calls_reserved) !== callsReserved)) {
            throw quotaError("SPORTRADAR_QUOTA_IDEMPOTENCY_CONFLICT");
          }
          return {
            duplicate: true,
            reservations: existing.rows,
            usage: null
          };
        }

        const usage = [];
        for (const budget of normalizedBudgets) {
          const account = accounts.get(budget.accountKey);
          if (!account.is_bootstrapped) {
            throw quotaError("SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED", { accountKey: budget.accountKey });
          }
          const usageResult = await client.query(
            `SELECT b.baseline_calls, b.captured_at,
                    (b.captured_at + interval '30 days' > now()) AS baseline_active,
                    COALESCE(SUM(r.calls_reserved),0)::bigint AS reserved_calls
             FROM public.sportradar_quota_bootstraps b
             LEFT JOIN public.sportradar_quota_reservations r
               ON r.account_key=b.account_key
              AND r.created_at >= GREATEST(b.captured_at, now() - interval '30 days')
             WHERE b.account_key=$1
             GROUP BY b.baseline_calls,b.captured_at`,
            [budget.accountKey]
          );
          if (!usageResult.rowCount) {
            throw quotaError("SPORTRADAR_QUOTA_BOOTSTRAP_REQUIRED", { accountKey: budget.accountKey });
          }
          const row = usageResult.rows[0];
          const baseline = row.baseline_active ? Number(row.baseline_calls) : 0;
          const usedCalls = baseline + Number(row.reserved_calls);
          const quotaLimit = Number(account.quota_limit);
          const safetyFloor = Number(account.safety_floor);
          if (![baseline, usedCalls, quotaLimit, safetyFloor].every(Number.isSafeInteger) ||
              usedCalls < 0 || quotaLimit < 1 || safetyFloor < 0) {
            throw quotaError("SPORTRADAR_QUOTA_USAGE_INVALID", { accountKey: budget.accountKey });
          }
          if (usedCalls + callsReserved > quotaLimit) {
            throw quotaError("SPORTRADAR_QUOTA_EXHAUSTED", {
              accountKey: budget.accountKey, usedCalls, quotaLimit, callsReserved
            });
          }
          if (!CRITICAL_PURPOSES.has(purpose) &&
              usedCalls + callsReserved > quotaLimit - safetyFloor) {
            throw quotaError("SPORTRADAR_QUOTA_SAFETY_FLOOR", {
              accountKey: budget.accountKey, usedCalls, quotaLimit, safetyFloor, callsReserved
            });
          }
          usage.push({ accountKey: budget.accountKey, usedCalls: usedCalls + callsReserved, quotaLimit });
        }

        const reservations = [];
        for (const budget of normalizedBudgets) {
          const id = randomUUID();
          const inserted = await client.query(
            `INSERT INTO public.sportradar_quota_reservations
               (id,account_key,idempotency_key,purpose,calls_reserved,status)
             VALUES ($1,$2,$3,$4,$5,'RESERVED')
             RETURNING id,account_key,idempotency_key,purpose,calls_reserved,status,created_at`,
            [id, budget.accountKey, idempotencyKey, purpose, callsReserved]
          );
          reservations.push(inserted.rows[0]);
        }
        return { duplicate: false, reservations, usage };
      });
    } catch (error) {
      throw normalizeDatabaseError(error);
    }

    // Cache refresh happens only after COMMIT and is never authoritative.
    if (!committed.duplicate) {
      await Promise.all(committed.usage.map(item =>
        cacheCommittedUsage(cache, item.accountKey, item.usedCalls, item.quotaLimit)
      ));
    }
    return committed;
  }

  async function markOutcome({ reservationIds, status, httpStatus = null }) {
    if (!Array.isArray(reservationIds) || reservationIds.length < 1 ||
        reservationIds.some(id => typeof id !== "string") ||
        !["COMPLETED", "HTTP_FAILED"].includes(status) ||
        (httpStatus !== null && (!Number.isSafeInteger(httpStatus) || httpStatus < 100 || httpStatus > 599))) {
      throw new TypeError("SPORTRADAR_QUOTA_OUTCOME_INPUT_INVALID");
    }
    try {
      return await withTransaction({ pool, transaction }, async client => {
        const result = await client.query(
          `UPDATE public.sportradar_quota_reservations
           SET status=$2,http_status=$3,updated_at=now(),completed_at=now()
           WHERE id=ANY($1::uuid[]) AND status='RESERVED'
           RETURNING id,status,http_status,completed_at`,
          [reservationIds, status, httpStatus]
        );
        if (result.rowCount !== reservationIds.length) {
          throw quotaError("SPORTRADAR_QUOTA_OUTCOME_NOT_PENDING");
        }
        return result.rows;
      });
    } catch (error) {
      throw normalizeDatabaseError(error);
    }
  }

  return Object.freeze({ ensureAccount, getUsage, bootstrapAccount, reserve, markOutcome });
}

export const AUTHORITATIVE_QUOTA_WINDOW_MS = WINDOW_MS;
