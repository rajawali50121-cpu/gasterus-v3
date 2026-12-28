import { config } from "../config.js";
import { query } from "../db.js";
import { SYSTEM_ACCOUNTS } from "../ledger.js";
import { logger } from "../logger.js";
import {
  calculateRequiredSportsbookRiskReserve,
  getSportsbookBetLimits
} from "./betting-service.js";

const DIAGNOSTIC_INTERVAL_MS = 60_000;
let lastDiagnosticAt = 0;

function expectedHost(name) {
  const value = String(process.env[name] ?? "").trim().toLowerCase();
  return value || null;
}

function expectedProjectRef() {
  const value = String(process.env.EXPECTED_SUPABASE_PROJECT_REF ?? "").trim();
  return value || null;
}

export function parseRuntimeConnectionUrl(value, expectedHostname = null, expectedProjectRef = null) {
  try {
    const parsed = new URL(String(value ?? ""));
    const hostname = parsed.hostname.toLowerCase();
    const normalizedExpectedHostname = String(expectedHostname ?? "").trim().toLowerCase();
    const normalizedExpectedProjectRef = String(expectedProjectRef ?? "").trim();
    return {
      parsed: hostname.length > 0,
      hostname: hostname || null,
      port: parsed.port || null,
      targetMatch: normalizedExpectedHostname ? hostname === normalizedExpectedHostname : null,
      projectRefMatch: normalizedExpectedProjectRef
        ? parsed.username.endsWith("." + normalizedExpectedProjectRef)
        : null
    };
  } catch {
    return {
      parsed: false, hostname: null, port: null,
      targetMatch: expectedHostname ? false : null,
      projectRefMatch: expectedProjectRef ? false : null
    };
  }
}

function safeRuntimeMetadata(value) {
  const text = String(value ?? "").trim();
  return /^[A-Za-z0-9_. -]{1,100}$/.test(text) ? text : "unavailable";
}

function safeProvider(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "supabase") return "supabase";
  return normalized ? "other" : "unset";
}

async function readRiskReserveBalance() {
  const result = await query(
    "SELECT current_balance::bigint AS balance FROM ledger_accounts WHERE account_code=$1",
    [SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE]
  );
  const balance = Number(result.rows[0]?.balance);
  return Number.isSafeInteger(balance) && balance >= 0 ? balance : null;
}

export async function emitSportsbookRuntimeDiagnostic({
  runtimeRole,
  now = Date.now(),
  loadRiskReserveBalance = readRiskReserveBalance,
  log = logger
} = {}) {
  if (!["api", "worker"].includes(runtimeRole)) {
    throw new TypeError("Unsupported sportsbook runtime diagnostic role");
  }
  if (now - lastDiagnosticAt < DIAGNOSTIC_INTERVAL_MS) {
    return { emitted: false, reason: "RATE_LIMITED" };
  }
  lastDiagnosticAt = now;

  const databaseUrl = process.env.DATABASE_URL_OVERRIDE || config.databaseUrl;
  const expectedSupabaseHost = expectedHost("EXPECTED_SUPABASE_HOST");
  const expectedSupabasePoolerHost = expectedHost("EXPECTED_SUPABASE_POOLER_HOST");
  const database = parseRuntimeConnectionUrl(
    databaseUrl,
    expectedSupabaseHost,
    expectedProjectRef()
  );
  const databasePooler = expectedSupabasePoolerHost
    ? parseRuntimeConnectionUrl(databaseUrl, expectedSupabasePoolerHost)
    : null;
  const expectedRedisHost = expectedHost("EXPECTED_REDIS_HOST");
  const redis = parseRuntimeConnectionUrl(config.redisUrl, expectedRedisHost);
  const expectedDatabaseHosts = [expectedSupabaseHost, expectedSupabasePoolerHost].filter(Boolean);
  const supabaseExpectedHostMatch = expectedDatabaseHosts.length
    ? expectedDatabaseHosts.includes(database.hostname)
    : null;

  // Bet placement limits are API acceptance configuration, not worker configuration.
  // Worker diagnostics must not misreport intentionally absent API-only variables.
  const betLimitsApplicable = runtimeRole === "api";
  const limits = betLimitsApplicable ? getSportsbookBetLimits(process.env) : null;
  const requiredRiskReserveBalance = limits
    ? calculateRequiredSportsbookRiskReserve(limits)
    : null;

  let riskReserveBalance = null;
  let riskReserveReadStatus = "unavailable";
  try {
    riskReserveBalance = await loadRiskReserveBalance();
    if (Number.isSafeInteger(riskReserveBalance) && riskReserveBalance >= 0) {
      riskReserveReadStatus = "available";
    } else {
      riskReserveBalance = null;
    }
  } catch {
    riskReserveBalance = null;
  }

  log.info("Sportsbook runtime isolation diagnostic", {
    runtimeRole,
    database: {
      urlParsed: database.parsed,
      hostname: database.hostname,
      port: database.port,
      expectedSupabaseHostMatch: expectedSupabaseHost ? database.targetMatch : null,
      expectedSupabasePoolerHostMatch: databasePooler?.targetMatch ?? null,
      expectedSupabaseHostOrPoolerMatch: supabaseExpectedHostMatch,
      supabaseProjectRefMatch: database.projectRefMatch
    },
    redis: {
      urlParsed: redis.parsed,
      hostname: redis.hostname,
      port: redis.port,
      expectedRedisHostMatch: redis.targetMatch
    },
    runtimeMetadata: {
      DATABASE_PROVIDER: safeProvider(process.env.DATABASE_PROVIDER),
      RAILWAY_ENVIRONMENT_NAME: safeRuntimeMetadata(process.env.RAILWAY_ENVIRONMENT_NAME),
      RAILWAY_SERVICE_NAME: safeRuntimeMetadata(process.env.RAILWAY_SERVICE_NAME)
    },
    betLimitsApplicable,
    betLimits: limits ? {
      SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR: limits.single.minStakeIdr,
      SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR: limits.single.maxStakeIdr,
      SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR: limits.single.maxPayoutIdr,
      SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR: limits.parlay.minStakeIdr,
      SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR: limits.parlay.maxStakeIdr,
      SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR: limits.parlay.maxPayoutIdr
    } : null,
    requiredRiskReserveBalance,
    riskReserveBalance,
    riskReserveReadStatus,
    riskReserveCoversRequired: Number.isSafeInteger(requiredRiskReserveBalance) &&
      Number.isSafeInteger(riskReserveBalance)
      ? riskReserveBalance >= requiredRiskReserveBalance
      : null
  });

  return { emitted: true };
}
