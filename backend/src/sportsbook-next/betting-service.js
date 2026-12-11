import { createHash, randomUUID } from "node:crypto";
import { query, tx } from "../db.js";
import { AppError, assert } from "../errors.js";
import { memberAccount, postSystemTransfer, postTransfer, SYSTEM_ACCOUNTS } from "../ledger.js";
import { enforceResponsiblePlay } from "../responsible-play.js";
import { audit } from "../audit.js";
import { SportradarClient } from "./sportradar-client.js";
import { loadSportsbookConfig } from "./config.js";
import { normalizeEventMarkets } from "./normalize.js";
import { getSportradarQuotaUsage, reserveSportradarCall, waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";
import { getSoccerV4QuotaUsage } from "./soccer-v4-quota.js";
import { loadRegularV1Config } from "./regular-v1-config.js";
import { normalizeRegularV1SportEventMarkets } from "./regular-v1-normalize.js";
import { reserveRegularV1Call, getRegularV1QuotaUsage, waitForRegularV1Request, applyRegularV1RateLimitCooldown } from "./regular-v1-quota.js";

const FEED_STATUS_KEY = "sportsbook:next:feed-status:v1";
const SNAPSHOT_KEY = "sportsbook:next:snapshot:v1";
const SOCCER_STATUS_KEY = "sportsbook:soccer-v4:status:v1";
const SOCCER_HEARTBEAT_KEY = "sportsbook:soccer-v4:worker-heartbeat:v1";
const SETTLEMENT_STATUS_KEY = "sportsbook:settlement:status:v1";
const SETTLEMENT_HEARTBEAT_KEY = "sportsbook:settlement:heartbeat:v1";
const REGULAR_V1_TICKET_VALIDATION_PREFIX = "sportsbook:regular-v1:ticket-validation:v1:";
const REGULAR_V1_TICKET_VALIDATION_TTL_SECONDS = 60;
const KICKOFF_CUTOFF_MINUTES = 5;
const ODDS_SCALE = 1_000_000n;
const MAX_LEGS = 10;
const PROVIDER_PRODUCT = "oddscomparison-prematch-v2";
const SUPPORTED_SETTLEMENT_CONTRACTS = Object.freeze({
  SOCCER_1X2_3WAY: { rule: "SOCCER_1X2_3WAY", outcomes: ["HOME", "DRAW", "AWAY"], requiresLine: false },
  SOCCER_ASIAN_HANDICAP_2WAY: { rule: "SOCCER_ASIAN_HANDICAP_2WAY", outcomes: ["HOME_HANDICAP", "AWAY_HANDICAP"], requiresLine: true },
  SOCCER_TOTALS_2WAY: { rule: "SOCCER_TOTALS_2WAY", outcomes: ["OVER", "UNDER"], requiresLine: true }
});

function safeIntegerEnv(env, name) {
  const value = String(env[name] ?? "").trim();
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function calculateSoccerResultQuotaRequirement({
  openDateCount = 0, correctionDateCount = 0, maxLookbackDays = 2,
  correctionWatchDays = 7, reserveNewDate = true
} = {}) {
  if (!Number.isSafeInteger(openDateCount) || openDateCount < 0 ||
      !Number.isSafeInteger(correctionDateCount) || correctionDateCount < 0 ||
      !Number.isSafeInteger(maxLookbackDays) || maxLookbackDays < 1 || maxLookbackDays > 14 ||
      !Number.isSafeInteger(correctionWatchDays) || correctionWatchDays < 1 || correctionWatchDays > 30) {
    throw new TypeError("SOCCER_RESULT_QUOTA_DEMAND_INVALID");
  }
  const callsPerOpenDate = 24 + maxLookbackDays + correctionWatchDays;
  return openDateCount * callsPerOpenDate +
    correctionDateCount * correctionWatchDays +
    (reserveNewDate ? callsPerOpenDate : 0);
}

const BETTING_LIMIT_ENV = Object.freeze({
  single: Object.freeze({
    label: "tunggal",
    minStake: "SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR",
    maxStake: "SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR",
    maxPayout: "SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR"
  }),
  parlay: Object.freeze({
    label: "mix parlay",
    minStake: "SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR",
    maxStake: "SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR",
    maxPayout: "SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR"
  })
});

function formatIdr(value) {
  return Number(value).toLocaleString("id-ID");
}

export function getSportsbookBetLimits(env = process.env) {
  return Object.fromEntries(Object.entries(BETTING_LIMIT_ENV).map(([kind, config]) => {
    const minStakeIdr = safeIntegerEnv(env, config.minStake);
    const maxStakeIdr = safeIntegerEnv(env, config.maxStake);
    const maxPayoutIdr = safeIntegerEnv(env, config.maxPayout);
    const configured = minStakeIdr !== null && maxStakeIdr !== null &&
      maxPayoutIdr !== null && maxStakeIdr >= minStakeIdr &&
      maxPayoutIdr >= minStakeIdr;
    return [kind, { minStakeIdr, maxStakeIdr, maxPayoutIdr, configured }];
  }));
}

export function getSportsbookTicketLimits(env = process.env, legCount) {
  assert(Number.isSafeInteger(legCount) && legCount >= 1 && legCount <= MAX_LEGS,
    400, "Jumlah pilihan taruhan tidak valid.", "SPORTSBOOK_LEGS_INVALID");
  const kind = legCount === 1 ? "single" : "parlay";
  const limits = getSportsbookBetLimits(env)[kind];
  const config = BETTING_LIMIT_ENV[kind];
  assert(limits.configured, 503,
    `Konfigurasi batas taruhan ${config.label} belum lengkap atau tidak valid.`,
    `SPORTSBOOK_${kind.toUpperCase()}_LIMITS_NOT_CONFIGURED`);
  return { ...limits, kind, label: config.label };
}

export function calculateRequiredSportsbookRiskReserve(limits) {
  const single = limits?.single;
  const parlay = limits?.parlay;
  if (![single, parlay].every(item => item?.configured === true)) return null;
  return Math.max(
    single.maxPayoutIdr - single.minStakeIdr,
    parlay.maxPayoutIdr - parlay.minStakeIdr
  );
}

function validateStakeBounds(stake, minStake, maxStake, betType = "taruhan") {
  assert(Number.isSafeInteger(stake) && stake > 0, 400,
    "Nominal taruhan tidak valid.", "SPORTSBOOK_STAKE_INVALID");
  assert(Number.isSafeInteger(minStake) && minStake > 0, 503,
    "Batas minimum taruhan belum dikonfigurasi.", "SPORTSBOOK_MIN_STAKE_NOT_CONFIGURED");
  assert(stake >= minStake, 400,
    `Nominal taruhan ${betType} di bawah batas minimum Rp${formatIdr(minStake)}.`, "SPORTSBOOK_STAKE_BELOW_MINIMUM");
  assert(Number.isSafeInteger(maxStake) && maxStake >= minStake, 503,
    "Batas maksimum taruhan belum dikonfigurasi.", "SPORTSBOOK_MAX_STAKE_NOT_CONFIGURED");
  assert(stake <= maxStake, 400,
    `Nominal taruhan ${betType} melebihi batas maksimum Rp${formatIdr(maxStake)}.`, "SPORTSBOOK_STAKE_LIMIT");
  return true;
}

export function decimalOddsToMicros(value) {
  const input = String(value ?? "").trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(input);
  if (!match) throw new AppError(400, "Format odds tidak valid.", "SPORTSBOOK_ODDS_INVALID");
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] || "").padEnd(6, "0") || "0");
  const micros = whole * ODDS_SCALE + fraction;
  if (micros <= ODDS_SCALE || micros > 1000n * ODDS_SCALE) {
    throw new AppError(400, "Nilai odds di luar batas aman.", "SPORTSBOOK_ODDS_OUT_OF_RANGE");
  }
  return micros;
}

function microsToDecimal(value) {
  const whole = value / ODDS_SCALE;
  const fraction = String(value % ODDS_SCALE).padStart(6, "0");
  return `${whole}.${fraction}`;
}

export function calculateSportsbookBetAmounts(stake, odds, maxPayout, betType = "tiket") {
  if (!Number.isSafeInteger(stake) || stake <= 0) {
    throw new AppError(400, "Nominal taruhan harus bilangan bulat positif.", "SPORTSBOOK_STAKE_INVALID");
  }
  if (!Array.isArray(odds) || odds.length < 1 || odds.length > MAX_LEGS) {
    throw new AppError(400, "Jumlah pilihan taruhan tidak valid.", "SPORTSBOOK_LEGS_INVALID");
  }
  if (!Number.isSafeInteger(maxPayout) || maxPayout <= 0) {
    throw new AppError(503, "Batas payout sportsbook belum dikonfigurasi.", "SPORTSBOOK_RISK_LIMIT_MISSING");
  }
  const values = odds.map(decimalOddsToMicros);
  const numerator = values.reduce((total, value) => total * value, 1n);
  const divisor = ODDS_SCALE ** BigInt(values.length - 1);
  const totalOddsMicros = numerator / divisor;
  const payout = (BigInt(stake) * totalOddsMicros) / ODDS_SCALE;
  if (payout > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(400, "Potensi payout melebihi batas numerik.", "SPORTSBOOK_PAYOUT_OVERFLOW");
  }
  const potentialPayout = Number(payout);
  if (potentialPayout > maxPayout) {
    throw new AppError(400, `Potensi payout ${betType} melebihi batas maksimum yang diizinkan.`, "SPORTSBOOK_PAYOUT_LIMIT");
  }
  return {
    totalOdds: microsToDecimal(totalOddsMicros),
    potentialPayout,
    oddsMicros: values.map(String)
  };
}

function parseRedisJson(raw, code) {
  if (!raw) throw new AppError(503, "Status feed Sportradar belum tersedia.", code);
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(503, "Status feed Sportradar tidak valid.", code);
  }
}

export async function getSportsbookBetAcceptanceReadiness({
  redis, env = process.env, now = Date.now(),
  loadMappingCounts = async () => {
    const result = await query(`
      SELECT pm.period_code,COUNT(*)::int AS count
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code=pm.market_code AND catalog.enabled=TRUE
      WHERE pm.provider_product='oddscomparison-prematch-v2'
        AND pm.sport_id='sr:sport:1'
        AND pm.period_code='FT'
        AND pm.mapping_status='VERIFIED'
        AND pm.enabled=TRUE
        AND pm.mapping_version >= 2
        AND pm.provider_definition->>'specifiers'=''
        AND catalog.settlement_rule=pm.market_code
        AND (
          (pm.provider_market_id='sr:market:1' AND pm.provider_market_name='1x2'
            AND pm.market_code='SOCCER_1X2_3WAY'
            AND pm.outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb) OR
          (pm.provider_market_id='sr:market:16' AND pm.provider_market_name='handicap'
            AND pm.market_code='SOCCER_ASIAN_HANDICAP_2WAY'
            AND pm.outcomes='{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb) OR
          (pm.provider_market_id='sr:market:18' AND pm.provider_market_name='total'
            AND pm.market_code='SOCCER_TOTALS_2WAY'
            AND pm.outcomes='{"OVER":"OVER","UNDER":"UNDER"}'::jsonb)
        )
      GROUP BY pm.period_code
    `);
    return Object.fromEntries(result.rows.map(row => [row.period_code, Number(row.count || 0)]));
  },
  loadRegularV1MappingCount = async () => {
    const result = await query(`
      SELECT COUNT(*)::int AS count
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code=pm.market_code AND catalog.enabled=TRUE
      WHERE pm.provider_product='oddscomparison-regular-v1'
        AND pm.sport_id='sr:sport:1'
        AND pm.provider_market_id='102'
        AND pm.provider_market_name='1x2_half_time'
        AND pm.period_code='HT'
        AND pm.market_code='SOCCER_1X2_3WAY'
        AND pm.mapping_status='VERIFIED'
        AND pm.enabled=TRUE
        AND pm.outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb
        AND pm.provider_definition->>'verification_source'='observed_regular_v1_schedule_payload'
        AND catalog.settlement_rule=pm.market_code
    `);
    return Number(result.rows[0]?.count || 0);
  },
  // Backward-compatible test seam; production uses period-separated counts.
  loadMappingCount = null,
  loadRiskReserveBalance = async () => {
    const result = await query(`
      SELECT current_balance::bigint AS balance
      FROM ledger_accounts
      WHERE account_code = 'SYSTEM:SPORTSBOOK_RISK_RESERVE'
    `);
    return result.rows[0] ? Number(result.rows[0].balance) : null;
  },
  loadResultPollingDemand = async ({ now, maxLookbackDays, correctionWatchDays, daysAhead }) => {
    const result = await query(`
      WITH date_demand AS (
        SELECT (e.scheduled_at AT TIME ZONE 'UTC')::date AS event_date,
               BOOL_OR(
                 t.status='OPEN'
                 AND NOT (r.verified=TRUE AND r.event_status IN ('closed','cancelled'))
                 AND COALESCE(r.event_status,'') NOT IN ('abandoned','postponed')
                 AND COALESCE((r.provider_payload->'soccer_v4'->>'review_required')::boolean,FALSE)=FALSE
               ) AS has_open_ticket,
               BOOL_OR(
                 t.status <> 'OPEN'
                 AND t.settled_at >= $1::timestamptz - ($3::text || ' days')::interval
                 AND COALESCE(r.event_status,'') NOT IN ('abandoned','postponed')
                 AND COALESCE((r.provider_payload->'soccer_v4'->>'review_required')::boolean,FALSE)=FALSE
               ) AS correction_watch
        FROM sportsbook_v2_events e
        JOIN sportsbook_v2_ticket_legs l
          ON regexp_replace(l.provider_event_id,'^sr:match:','sr:sport_event:') =
             regexp_replace(e.provider_event_id,'^sr:match:','sr:sport_event:')
        JOIN sportsbook_v2_tickets t ON t.id=l.ticket_id
        LEFT JOIN sportsbook_v2_event_results r
          ON regexp_replace(e.provider_event_id,'^sr:match:','sr:sport_event:') =
             regexp_replace(r.provider_event_id,'^sr:match:','sr:sport_event:')
        WHERE e.scheduled_at IS NOT NULL
          AND (
            (t.status='OPEN'
              AND e.scheduled_at >= $1::timestamptz - ($2::text || ' days')::interval
              AND e.scheduled_at <= $1::timestamptz + ($4::text || ' days')::interval)
            OR (t.status <> 'OPEN' AND t.settled_at IS NOT NULL
              AND t.settled_at >= $1::timestamptz - ($3::text || ' days')::interval)
          )
        GROUP BY 1
      )
      SELECT COUNT(*) FILTER (WHERE has_open_ticket)::int AS open_date_count,
             COUNT(*) FILTER (WHERE NOT has_open_ticket AND correction_watch)::int AS correction_date_count
      FROM date_demand
    `, [now, maxLookbackDays, correctionWatchDays, daysAhead]);
    return {
      openDateCount: Number(result.rows[0]?.open_date_count || 0),
      correctionDateCount: Number(result.rows[0]?.correction_date_count || 0)
    };
  }
}) {
  const reasons = [];
  if (String(env.SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED || "").toLowerCase() !== "true") {
    reasons.push("PROVIDER_PRICE_REVALIDATION_DISABLED");
  }
  if (String(env.SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED || "").toLowerCase() === "true" &&
      !String(env.SPORTRADAR_API_KEY || "").trim()) {
    reasons.push("PROVIDER_API_KEY_MISSING");
  }
  if (String(env.SPORTSBOOK_BET_ACCEPTANCE_ENABLED || "").toLowerCase() !== "true") reasons.push("BET_ACCEPTANCE_DISABLED");
  if (String(env.SPORTRADAR_ODDS_ENABLED || "").toLowerCase() !== "true") reasons.push("ODDS_WORKER_DISABLED");
  if (String(env.SPORTSBOOK_SETTLEMENT_ENABLED || "").toLowerCase() !== "true") reasons.push("SETTLEMENT_ENGINE_DISABLED");
  const oddsAccessLevel = String(env.SPORTRADAR_ACCESS_LEVEL || "").trim().toLowerCase();
  if (!["trial", "production"].includes(oddsAccessLevel)) reasons.push("SPORTRADAR_ACCESS_LEVEL_UNSUPPORTED");
  if (String(env.SPORTRADAR_QUOTA_BASELINE_CONFIRMED || "").toLowerCase() !== "true") reasons.push("QUOTA_BASELINE_UNCONFIRMED");
  if (String(env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() !== "true") reasons.push("SOCCER_RESULTS_WORKER_DISABLED");
  const soccerAccessLevel = String(env.SPORTRADAR_SOCCER_ACCESS_LEVEL || env.SPORTRADAR_ACCESS_LEVEL || "").trim().toLowerCase();
  if (!["trial", "production"].includes(soccerAccessLevel)) reasons.push("SOCCER_ACCESS_LEVEL_UNSUPPORTED");
  if (String(env.SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED || "").toLowerCase() !== "true") reasons.push("SOCCER_QUOTA_BASELINE_UNCONFIRMED");
  const soccerMaxCalls = safeIntegerEnv(env, "SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS");
  const soccerInitialRaw = String(env.SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE ?? "").trim();
  const soccerInitialUsage = /^\d+$/.test(soccerInitialRaw) ? Number(soccerInitialRaw) : null;
  const soccerPollMinutes = Number(env.SPORTRADAR_SOCCER_POLL_MINUTES ?? 60);
  const soccerLookbackDays = Number(env.SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS ?? 2);
  const soccerCorrectionWatchDays = Number(env.SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS ?? 7);
  const soccerDaysAhead = Number(env.SPORTRADAR_DAYS_AHEAD ?? 3);
  let soccerDemand = null;
  let soccerMinimumCalls = Number.POSITIVE_INFINITY;
  let soccerQuotaUsage = null;
  const soccerConfigValid = Number.isInteger(soccerPollMinutes) && soccerPollMinutes === 60 &&
    Number.isInteger(soccerLookbackDays) && soccerLookbackDays >= 1 && soccerLookbackDays <= 14 &&
    Number.isInteger(soccerCorrectionWatchDays) && soccerCorrectionWatchDays >= 1 && soccerCorrectionWatchDays <= 30 &&
    Number.isInteger(soccerDaysAhead) && soccerDaysAhead >= 0 && soccerDaysAhead <= 14;
  if (soccerConfigValid) {
    try {
      soccerDemand = await loadResultPollingDemand({
        now: new Date(now), maxLookbackDays: soccerLookbackDays,
        correctionWatchDays: soccerCorrectionWatchDays, daysAhead: soccerDaysAhead
      });
      soccerMinimumCalls = calculateSoccerResultQuotaRequirement({
        openDateCount: soccerDemand.openDateCount,
        correctionDateCount: soccerDemand.correctionDateCount,
        maxLookbackDays: soccerLookbackDays,
        correctionWatchDays: soccerCorrectionWatchDays
      });
    } catch {
      reasons.push("SOCCER_RESULT_DEMAND_UNAVAILABLE");
    }
  }
  if (!soccerConfigValid || !soccerMaxCalls || !Number.isSafeInteger(soccerInitialUsage) ||
      soccerInitialUsage < 0 || soccerInitialUsage > soccerMaxCalls ||
      soccerMaxCalls - soccerInitialUsage < soccerMinimumCalls) {
    reasons.push("SOCCER_QUOTA_BUDGET_INSUFFICIENT");
  }
  if (soccerMaxCalls && Number.isSafeInteger(soccerInitialUsage) && soccerInitialUsage >= 0) {
    try {
      soccerQuotaUsage = await getSoccerV4QuotaUsage(redis, {
        initialCallsUsed30Days: soccerInitialUsage,
        maxCallsPer30Days: soccerMaxCalls
      });
      if (soccerQuotaUsage.remaining < soccerMinimumCalls) {
        reasons.push("SOCCER_LIVE_QUOTA_BUDGET_INSUFFICIENT");
      }
    } catch {
      reasons.push("SOCCER_LIVE_QUOTA_USAGE_UNAVAILABLE");
    }
  } else {
    reasons.push("SOCCER_LIVE_QUOTA_CONFIG_INVALID");
  }

  const maxCalls = safeIntegerEnv(env, "SPORTRADAR_MAX_CALLS_PER_30_DAYS");
  const initialRaw = String(env.SPORTRADAR_INITIAL_30_DAY_USAGE ?? "").trim();
  const initialUsage = /^\d+$/.test(initialRaw) ? Number(initialRaw) : null;
  const marketPollMinutes = Number(env.SPORTSBOOK_POLL_MINUTES ?? 150);
  const daysAhead = Number(env.SPORTRADAR_DAYS_AHEAD ?? 3);
  const sportCount = String(env.SPORTRADAR_SPORT_IDS || "sr:sport:1").split(",").map(value => value.trim()).filter(Boolean).length;
  const targetEvents = Number(env.SPORTRADAR_TARGET_EVENTS ?? 50);
  const marketPageSize = Number(env.SPORTRADAR_MARKET_PAGE_SIZE ?? 50);
  const horizonValid = Number.isInteger(daysAhead) && daysAhead >= 0 && daysAhead <= 14;
  const marketCadenceValid = Number.isInteger(marketPollMinutes) && marketPollMinutes >= 1 &&
    horizonValid && sportCount > 0 &&
    Number.isSafeInteger(targetEvents) && targetEvents > 0 &&
    Number.isSafeInteger(marketPageSize) && marketPageSize > 0;
  const marketPagesPerCycle = marketCadenceValid ? Math.ceil(targetEvents / marketPageSize) : Number.POSITIVE_INFINITY;
  const marketCycles30Days = marketCadenceValid
    ? Math.ceil((30 * 24 * 60) / marketPollMinutes) : Number.POSITIVE_INFINITY;
  const futureMarketRefreshes30Days = marketCadenceValid ? daysAhead * 30 : Number.POSITIVE_INFINITY;
  const minimumMarketCalls = marketCadenceValid
    ? (marketCycles30Days + futureMarketRefreshes30Days) * marketPagesPerCycle * sportCount
    : Number.POSITIVE_INFINITY;
  const minimumCalls = minimumMarketCalls + 90;
  const betRevalidationBudget = safeIntegerEnv(env, "SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS");
  if (!maxCalls || !Number.isSafeInteger(initialUsage) || initialUsage < 0 ||
      maxCalls - initialUsage < minimumCalls) reasons.push("ODDS_COMPARISON_QUOTA_BUDGET_INSUFFICIENT");
  if (String(env.SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED || "").toLowerCase() === "true" &&
      (!betRevalidationBudget || !maxCalls || !Number.isSafeInteger(initialUsage) || initialUsage < 0 ||
       maxCalls - initialUsage < minimumCalls + betRevalidationBudget)) {
    reasons.push("PROVIDER_REVALIDATION_QUOTA_BUDGET_INSUFFICIENT");
  }
  if (maxCalls && Number.isSafeInteger(initialUsage) && initialUsage >= 0) {
    try {
      const quotaUsage = await getSportradarQuotaUsage(redis, {
        initialCallsUsed30Days: initialUsage,
        maxCallsPer30Days: maxCalls,
        maxCallsPerHour: Number(env.SPORTRADAR_MAX_CALLS_PER_HOUR ?? 0),
        betRevalidationCallsPer30Days: betRevalidationBudget || 0
      });
      if (quotaUsage.workerRemaining < minimumCalls) {
        reasons.push("ODDS_COMPARISON_LIVE_WORKER_BUDGET_INSUFFICIENT");
      }
      if (String(env.SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED || "").toLowerCase() === "true" &&
          quotaUsage.betRevalidationRemaining < 1) {
        reasons.push("PROVIDER_REVALIDATION_LIVE_BUDGET_EXHAUSTED");
      }
    } catch {
      reasons.push("SPORTRADAR_LIVE_QUOTA_USAGE_UNAVAILABLE");
    }
  } else {
    reasons.push("SPORTRADAR_LIVE_QUOTA_CONFIG_INVALID");
  }

  if (!safeIntegerEnv(env, "SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS")) reasons.push("PROVIDER_TIMESTAMP_MAX_AGE_NOT_CONFIGURED");
  const bettingLimits = getSportsbookBetLimits(env);
  if (!bettingLimits.single.configured) reasons.push("SINGLE_BET_LIMITS_NOT_CONFIGURED");
  if (!bettingLimits.parlay.configured) reasons.push("PARLAY_BET_LIMITS_NOT_CONFIGURED");

  let riskReserveBalance = null;
  // Member stake is held separately in SPORTSBOOK_HOLD. The reserve must
  // cover the greatest maximum-profit exposure across single and mix parlay.
  const requiredRiskReserve = calculateRequiredSportsbookRiskReserve(bettingLimits);
  try {
    riskReserveBalance = await loadRiskReserveBalance();
    if (!Number.isSafeInteger(riskReserveBalance) || riskReserveBalance < 0 ||
        !Number.isSafeInteger(requiredRiskReserve) || riskReserveBalance < requiredRiskReserve) {
      reasons.push("RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT");
    }
  } catch {
    reasons.push("RISK_RESERVE_ACCOUNT_UNAVAILABLE");
  }

  let verifiedMappingCount = 0;
  let verifiedHtMappingCount = 0;
  try {
    if (typeof loadMappingCount === "function") {
      verifiedMappingCount = await loadMappingCount();
    } else {
      const counts = await loadMappingCounts();
      verifiedMappingCount = Number(counts?.FT || 0);
    }
    verifiedHtMappingCount = String(env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true"
      ? await loadRegularV1MappingCount()
      : 0;
    if (!Number.isSafeInteger(verifiedMappingCount) || verifiedMappingCount < 1) {
      reasons.push("NO_VERIFIED_MARKET_MAPPINGS");
    } else if (verifiedMappingCount !== 3) {
      reasons.push("SPORTSBOOK_MARKET_MAPPING_INCOMPLETE");
    }
    if (!Number.isSafeInteger(verifiedHtMappingCount) || verifiedHtMappingCount < 0) {
      verifiedHtMappingCount = 0;
    }
  } catch {
    reasons.push("MARKET_MAPPING_SCHEMA_UNAVAILABLE");
  }
  let feedStatus = null;
  let snapshot = null;
  let regularV1Status = null;
  let regularV1Quota = null;
  let soccerStatus = null;
  let settlementStatus = null;
  let soccerHeartbeatAt = null;
  let settlementHeartbeatAt = null;
  try {
    const [
      statusRaw, snapshotRaw, regularV1StatusRaw, soccerStatusRaw,
      soccerHeartbeatRaw, settlementStatusRaw, settlementHeartbeatRaw
    ] = await Promise.all([
      redis.get(FEED_STATUS_KEY), redis.get(SNAPSHOT_KEY),
      String(env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true"
        ? redis.get("sportsbook:regular-v1:status:v1").catch(() => null) : Promise.resolve(null),
      redis.get(SOCCER_STATUS_KEY), redis.get(SOCCER_HEARTBEAT_KEY),
      redis.get(SETTLEMENT_STATUS_KEY), redis.get(SETTLEMENT_HEARTBEAT_KEY)
    ]);
    feedStatus = parseRedisJson(statusRaw, "SPORTSBOOK_FEED_STATUS_INVALID");
    snapshot = parseRedisJson(snapshotRaw, "SPORTSBOOK_SNAPSHOT_INVALID");
    if (regularV1StatusRaw) {
      try { regularV1Status = JSON.parse(regularV1StatusRaw); } catch {}
    }
    soccerStatus = parseRedisJson(soccerStatusRaw, "SOCCER_RESULTS_STATUS_INVALID");
    settlementStatus = parseRedisJson(settlementStatusRaw, "SPORTSBOOK_SETTLEMENT_STATUS_INVALID");
    const soccerTime = Date.parse(String(soccerHeartbeatRaw || ""));
    if (Number.isFinite(soccerTime)) soccerHeartbeatAt = soccerTime;
    const settlementTime = Date.parse(String(settlementHeartbeatRaw || ""));
    if (Number.isFinite(settlementTime)) settlementHeartbeatAt = settlementTime;
  } catch (error) {
    reasons.push(error?.code || "SPORTSBOOK_FEED_STATE_UNAVAILABLE");
  }

  if (feedStatus?.complete !== true || feedStatus?.quotaLimited === true || feedStatus?.errorCount > 0) {
    reasons.push("SPORTSBOOK_FEED_NOT_HEALTHY");
  }
  if (snapshot?.complete !== true) reasons.push("SPORTSBOOK_SNAPSHOT_INCOMPLETE");
  if (soccerStatus?.complete === false || soccerStatus?.code || soccerStatus?.pagination?.complete === false) {
    reasons.push("SOCCER_RESULTS_WORKER_UNHEALTHY");
  }
  const maxSoccerHeartbeatAgeMs = Math.max(3 * soccerPollMinutes * 60_000, 3 * 60 * 60_000);
  if (soccerHeartbeatAt === null || soccerHeartbeatAt > now + 60_000 ||
      now - soccerHeartbeatAt > maxSoccerHeartbeatAgeMs) {
    reasons.push("SOCCER_RESULTS_HEARTBEAT_STALE");
  }
  if (settlementStatus?.healthy !== true) reasons.push("SETTLEMENT_WORKER_UNHEALTHY");
  const settlementSummary = settlementStatus?.summary;
  const settlementSummaryFields = ["manualReviewPending", "manualReview", "liquidityBlocked"];
  const settlementSummaryValid = settlementSummary !== null &&
    typeof settlementSummary === "object" && !Array.isArray(settlementSummary) &&
    settlementSummaryFields.every(field =>
      Number.isSafeInteger(settlementSummary[field]) && settlementSummary[field] >= 0
    );
  if (!settlementSummaryValid) {
    // Missing or malformed operator-attention state must never open bet acceptance.
    reasons.push("SETTLEMENT_WORKER_SUMMARY_INVALID");
  } else {
    const pendingManualReviews = settlementSummary.manualReviewPending;
    const currentManualReviews = settlementSummary.manualReview;
    const liquidityBlockedTickets = settlementSummary.liquidityBlocked;
    if (pendingManualReviews > 0 || currentManualReviews > 0) {
      // Block immediately in the cycle that first flags an open ticket for review;
      // manualReviewPending is refreshed from the database on the next cycle.
      reasons.push("SPORTSBOOK_MANUAL_REVIEW_PENDING");
    }
    if (liquidityBlockedTickets > 0) {
      reasons.push("SPORTSBOOK_SETTLEMENT_LIQUIDITY_BLOCKED");
    }
  }
  const settlementPollSeconds = Number(env.SPORTSBOOK_SETTLEMENT_POLL_SECONDS ?? 15);
  const maxSettlementHeartbeatAgeMs = Math.max(10 * settlementPollSeconds * 1000, 5 * 60_000);
  if (settlementHeartbeatAt === null || settlementHeartbeatAt > now + 60_000 ||
      now - settlementHeartbeatAt > maxSettlementHeartbeatAgeMs) {
    reasons.push("SETTLEMENT_HEARTBEAT_STALE");
  }

  if (String(env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true") {
    try {
      const regularConfig = loadRegularV1Config(env);
      regularV1Quota = await getRegularV1QuotaUsage(redis,regularConfig,now);
    } catch {
      // Regular v1 remains an optional HT source; do not take healthy FT offline.
      regularV1Quota = null;
    }
  }

  return {
    enabled: reasons.length === 0,
    reasons: [...new Set(reasons)],
    verifiedMappingCount,
    requiredMappingCount: 3,
    verifiedHtMappingCount,
    requiredHtMappingCount: 1,
    htMappingsReady: verifiedHtMappingCount >= 1,
    mappingWarnings: verifiedHtMappingCount >= 1 ? [] : ["HT_MARKET_MAPPING_NOT_YET_VERIFIED"],
    regularV1: {
      enabled: String(env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true",
      workerHealthy: regularV1Status?.healthy === true && regularV1Status?.complete === true,
      completedAt: regularV1Status?.completedAt ?? null,
      quota: regularV1Quota
    },
    bettingLimits: {
      single: {
        minStakeIdr: bettingLimits.single.minStakeIdr,
        maxStakeIdr: bettingLimits.single.maxStakeIdr,
        maxPayoutIdr: bettingLimits.single.maxPayoutIdr
      },
      parlay: {
        minStakeIdr: bettingLimits.parlay.minStakeIdr,
        maxStakeIdr: bettingLimits.parlay.maxStakeIdr,
        maxPayoutIdr: bettingLimits.parlay.maxPayoutIdr
      }
    },
    soccerQuota: {
      ...(soccerQuotaUsage || {}),
      requiredCalls: Number.isFinite(soccerMinimumCalls) ? soccerMinimumCalls : null,
      openTicketDates: soccerDemand?.openDateCount ?? null,
      correctionWatchDates: soccerDemand?.correctionDateCount ?? null
    },
    riskReserveBalance,
    requiredRiskReserveBalance: requiredRiskReserve,
    soccerHeartbeatAt: soccerHeartbeatAt ? new Date(soccerHeartbeatAt).toISOString() : null,
    settlementHeartbeatAt: settlementHeartbeatAt ? new Date(settlementHeartbeatAt).toISOString() : null,
    kickoffCutoffMinutes: KICKOFF_CUTOFF_MINUTES
  };
}

export function combineSportsbookReadinessWithFeed(readiness, snapshot) {
  const hasFreshBettableSelection = snapshot?.betAcceptanceEnabled === true;
  const reasons = Array.isArray(readiness?.reasons) ? [...readiness.reasons] : [];
  if (!hasFreshBettableSelection) reasons.push("NO_FRESH_BETTABLE_SELECTIONS");
  return {
    ...readiness,
    enabled: readiness?.enabled === true && hasFreshBettableSelection,
    reasons: [...new Set(reasons)],
    hasFreshBettableSelection
  };
}

export function toMemberSportsbookReadiness(readiness) {
  const verifiedFt = Number.isSafeInteger(readiness?.verifiedMappingCount)
    ? readiness.verifiedMappingCount : 0;
  const verifiedHt = Number.isSafeInteger(readiness?.verifiedHtMappingCount)
    ? readiness.verifiedHtMappingCount : 0;
  const requiredFt = Number.isSafeInteger(readiness?.requiredMappingCount)
    ? readiness.requiredMappingCount : 3;
  const requiredHt = Number.isSafeInteger(readiness?.requiredHtMappingCount)
    ? readiness.requiredHtMappingCount : 1;
  return {
    enabled: readiness?.enabled === true,
    reasons: Array.isArray(readiness?.reasons) ? readiness.reasons : [],
    marketMappings: {
      FT: { verified: verifiedFt, required: requiredFt, ready: verifiedFt === requiredFt },
      HT: { verified: verifiedHt, required: requiredHt, ready: verifiedHt === requiredHt }
    },
    mappingWarnings: Array.isArray(readiness?.mappingWarnings) ? readiness.mappingWarnings : [],
    kickoffCutoffMinutes: KICKOFF_CUTOFF_MINUTES,
    bettingLimits: readiness?.bettingLimits || null
  };
}

export function normalizeSportsbookLegInput(leg) {
  assert(leg && typeof leg === "object", 400, "Pilihan taruhan tidak valid.", "SPORTSBOOK_LEG_INVALID");
  const providerEventId = String(leg.providerEventId || "");
  const providerMarketKey = String(leg.providerMarketKey || "");
  const providerBookId = String(leg.providerBookId || "");
  const providerSelectionKey = String(leg.providerSelectionKey || "");
  assert(/^sr:sport_event:\d+$/.test(providerEventId), 400, "ID pertandingan Sportradar tidak valid.", "SPORTSBOOK_EVENT_ID_INVALID");
  assert(providerMarketKey.length > 0 && providerMarketKey.length <= 512, 400, "Market tidak valid.", "SPORTSBOOK_MARKET_INVALID");
  assert(providerBookId.length > 0 && providerBookId.length <= 128, 400, "Bookmaker tidak valid.", "SPORTSBOOK_BOOK_INVALID");
  assert(providerSelectionKey.length > 0 && providerSelectionKey.length <= 256, 400, "Pilihan odds tidak valid.", "SPORTSBOOK_SELECTION_INVALID");
  const expectedOdds = String(leg.expectedOdds ?? "");
  const expectedOddsMicros = decimalOddsToMicros(expectedOdds);
  return { providerEventId, providerMarketKey, providerBookId, providerSelectionKey, expectedOdds, expectedOddsMicros };
}

function requestFingerprint(stake, legs) {
  const payload = JSON.stringify({
    stake,
    legs: legs.map(leg => ({
      providerEventId: leg.providerEventId,
      providerMarketKey: leg.providerMarketKey,
      providerBookId: leg.providerBookId,
      providerSelectionKey: leg.providerSelectionKey,
      expectedOddsMicros: String(leg.expectedOddsMicros)
    }))
  });
  return createHash("sha256").update(payload).digest("hex");
}

function mapExistingTicket(row, fingerprint) {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  assert(metadata.requestFingerprint === fingerprint, 409,
    "Idempotency key sudah digunakan untuk tiket dengan isi berbeda.", "SPORTSBOOK_IDEMPOTENCY_CONFLICT");
  return {
    id: row.id, invoice: row.invoice, stake: Number(row.stake),
    totalOdds: String(row.total_odds), potentialPayout: Number(row.potential_payout),
    status: row.status, ledgerTransactionId: row.ledger_transaction_id,
    balanceBefore: Number(row.balance_before), balanceAfter: Number(row.balance_after),
    duplicate: true
  };
}

async function loadBettablePrice(client, leg, nowMs, env) {
  const regularV1 = leg.providerMarketKey.startsWith("regular-v1:");
  const providerProduct = regularV1 ? "oddscomparison-regular-v1" : PROVIDER_PRODUCT;
  const periodCode = regularV1 ? "HT" : "FT";
  const executeQuery = typeof client === "function" ? client : client?.query?.bind(client);
  assert(typeof executeQuery === "function", 500,
    "Koneksi database untuk validasi harga tidak tersedia.", "SPORTSBOOK_DATABASE_CLIENT_INVALID");
  const result = await executeQuery(`
    SELECT e.provider_event_id, e.sport_id,
           CASE WHEN $5='oddscomparison-regular-v1'
             THEN COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at)
             ELSE e.scheduled_at END AS scheduled_at,
           CASE WHEN $5='oddscomparison-regular-v1'
             THEN COALESCE(e.provider_payload->'regularV1'->>'eventStatus',e.event_status)
             ELSE e.event_status END AS event_status,
           mapped.provider_product,
           CASE WHEN $5='oddscomparison-regular-v1'
             THEN COALESCE((e.provider_payload->'regularV1'->>'startTimeConfirmed')::boolean,FALSE)
             ELSE COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)
           END AS start_time_confirmed,
           CASE WHEN $5='oddscomparison-regular-v1'
             THEN NULLIF(e.provider_payload->'regularV1'->>'replacedBy','')
             ELSE NULLIF(e.provider_payload->>'replacedBy','')
           END AS replaced_by,
           m.provider_market_key, m.provider_market_id, m.market_name,
           m.is_live, m.is_active AS market_active, m.provider_payload AS market_payload,
           p.provider_book_id, p.provider_book_name, p.provider_selection_key,
           CASE WHEN $5='oddscomparison-regular-v1'
             AND p.provider_selection_key ~ '^field:[0-9]+[|][a-z]+$'
             THEN split_part(split_part(p.provider_selection_key,'|',1),':',2)
             ELSE NULL END AS field_id,
           p.outcome_type, p.outcome_name,
           p.odds_decimal::text AS odds_decimal, p.line_value, p.is_active AS price_active,
           COALESCE(p.source_updated_at,m.provider_generated_at) AS source_updated_at, p.received_at,
           mapped.market_code, mapped.settlement_rule, mapped.mapping_status,
           mapped.mapping_version, mapped.period_code, mapped.outcomes,
           mapped.mapping_count
    FROM sportsbook_v2_events e
    JOIN sportsbook_v2_markets m
      ON m.provider_event_id = e.provider_event_id
    JOIN sportsbook_v2_prices p
      ON p.provider_event_id = m.provider_event_id
     AND p.provider_market_key = m.provider_market_key
    LEFT JOIN LATERAL (
      SELECT pm.provider_product, pm.market_code, catalog.settlement_rule, pm.mapping_status,
             pm.mapping_version, pm.period_code, pm.outcomes,
             COUNT(*) OVER() AS mapping_count
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code = pm.market_code
       AND catalog.enabled = TRUE
      WHERE pm.provider_product = $5
        AND pm.sport_id = e.sport_id
        AND pm.provider_market_id = m.provider_market_id
        AND regexp_replace(lower(pm.provider_market_name),'[^a-z0-9]+','','g') =
            regexp_replace(lower(m.market_name),'[^a-z0-9]+','','g')
        AND pm.period_code=$6
        AND pm.mapping_status = 'VERIFIED'
        AND pm.enabled = TRUE
        AND COALESCE(pm.provider_definition->>'specifiers', '') =
            COALESCE(m.provider_payload->>'specifiers', '')
    ) mapped ON TRUE
    WHERE e.provider_event_id = $1
      AND m.provider_market_key = $2
      AND p.provider_book_id = $3
      AND p.provider_selection_key = $4
    FOR SHARE OF e, m, p
  `, [
    leg.providerEventId, leg.providerMarketKey, leg.providerBookId,
    leg.providerSelectionKey, providerProduct, periodCode
  ]);
  assert(result.rows.length >= 1, 409,
    "Harga pilihan sudah berubah atau tidak tersedia. Muat ulang odds.", "SPORTSBOOK_PRICE_UNAVAILABLE");
  const row = result.rows[0];
  if (regularV1) {
    assert(row.provider_market_id === "102" && row.market_name === "1x2_half_time" &&
      row.provider_market_key === "regular-v1:102|1x2_half_time" &&
      row.period_code === "HT" && row.provider_product === "oddscomparison-regular-v1",
    409, "Identitas market Regular v1 HT tidak cocok.", "SPORTSBOOK_REGULAR_V1_MARKET_IDENTITY_INVALID");
    assert(row.source_updated_at != null, 409,
      "Timestamp provider Regular v1 tidak tersedia; HT tidak dapat diterima.", "SPORTSBOOK_REGULAR_V1_TIMESTAMP_MISSING");
  }
  if (Number(row.mapping_count || 0) > 1 || result.rows.length > 1) {
    throw new AppError(409, "Mapping market ambigu; taruhan ditahan untuk pemeriksaan operator.", "SPORTSBOOK_MARKET_MAPPING_AMBIGUOUS");
  }
  assert(row.market_code && row.mapping_status === "VERIFIED", 409,
    "Market belum memiliki mapping settlement resmi yang diverifikasi.", "SPORTSBOOK_MARKET_UNMAPPED");
  const settlementContract = SUPPORTED_SETTLEMENT_CONTRACTS[String(row.market_code || "")];
  assert(settlementContract && settlementContract.rule === row.settlement_rule,
    409, "Market ini belum didukung oleh evaluator settlement aktif.", "SPORTSBOOK_SETTLEMENT_RULE_UNSUPPORTED");
  assert(String(row.sport_id) === "sr:sport:1", 409,
    "Jenis olahraga ini belum diaktifkan untuk taruhan.", "SPORTSBOOK_SPORT_UNSUPPORTED");
  const outcomeMap = row.outcomes && typeof row.outcomes === "object" ? row.outcomes : {};
  const outcomeCode = outcomeMap[String(row.outcome_type || "").toUpperCase()];
  assert(typeof outcomeCode === "string" && settlementContract.outcomes.includes(outcomeCode),
    409, "Outcome belum memiliki mapping settlement yang diverifikasi.", "SPORTSBOOK_OUTCOME_UNMAPPED");
  const lineValue = row.line_value == null ? null : String(row.line_value);
  if (settlementContract.requiresLine) {
    const lineNumber = Number(lineValue);
    assert(lineValue !== null && Number.isFinite(lineNumber) && Number.isInteger(lineNumber * 4),
      409, "Line market tidak valid untuk settlement Asian Handicap/Total.", "SPORTSBOOK_SETTLEMENT_LINE_INVALID");
  }
  assert(row.market_active === true && row.price_active === true && row.is_live === false,
    409, "Market atau harga sudah ditutup.", "SPORTSBOOK_MARKET_NOT_OPEN");
  const eventStatus = String(row.event_status || "").toLowerCase();
  assert(["not_started", "scheduled"].includes(eventStatus), 409,
    "Status pertandingan tidak mengizinkan taruhan prematch.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  assert(row.scheduled_at && new Date(row.scheduled_at).getTime() > nowMs, 409,
    "Jadwal pertandingan sudah dimulai atau tidak valid.", "SPORTSBOOK_EVENT_STARTED");
  // The stored snapshot is a lookup/mapping reference only. Its ingestion
  // age must not reject a ticket when the exact selection is revalidated
  // against the live provider immediately afterwards.
  assert(row.start_time_confirmed === true, 409,
    "Jadwal belum dikonfirmasi oleh Sportradar.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(!row.replaced_by, 409,
    "Pertandingan telah digantikan oleh event provider lain.", "SPORTSBOOK_EVENT_REPLACED");

  const storedOddsMicros = decimalOddsToMicros(row.odds_decimal);
  assert(storedOddsMicros === leg.expectedOddsMicros, 409,
    "Harga odds berubah. Periksa harga terbaru sebelum mengirim tiket.", "SPORTSBOOK_PRICE_CHANGED");


  return { row, outcomeCode, odds: row.odds_decimal, lineValue, periodCode: row.period_code, providerProduct };
}


export function verifyRegularV1BetPrice(providerPayload, leg, storedRow, nowMs = Date.now()) {
  let normalized;
  try {
    normalized = normalizeRegularV1SportEventMarkets(providerPayload, new Date(nowMs).toISOString());
  } catch {
    throw new AppError(503, "Respons revalidasi Regular v1 tidak valid.", "SPORTSBOOK_PROVIDER_RESPONSE_INVALID");
  }
  const event = normalized;
  const market = event.markets.find(item =>
    item.providerProduct === "oddscomparison-regular-v1" &&
    item.id === "102" && item.name === "1x2_half_time"
  );
  const providerTimestampMs = Date.parse(String(market?.providerGeneratedAt || ""));
  if (!market || market.providerGeneratedAtInvalid === true ||
      !Number.isFinite(providerTimestampMs) ||
      providerTimestampMs > nowMs + 60_000 || nowMs - providerTimestampMs > 120_000) {
    throw new AppError(503, "generated_at Regular v1 tidak tersedia atau lebih lama dari batas 120 detik.", "SPORTSBOOK_REGULAR_V1_DATA_STALE");
  }
  assert(event.id === leg.providerEventId, 503,
    "Regular v1 mengembalikan pertandingan yang berbeda.", "SPORTSBOOK_PROVIDER_EVENT_MISMATCH");
  assert(event.startTimeConfirmed === true && !event.replacedBy, 409,
    "Jadwal Regular v1 belum dikonfirmasi atau event telah diganti.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(String(event.status || "").toLowerCase() === "not_started", 409,
    "Pertandingan tidak lagi berstatus prematch menurut Regular v1.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  const providerStart = Date.parse(String(event.scheduled || ""));
  const storedStart = new Date(storedRow.scheduled_at).getTime();
  assert(Number.isFinite(providerStart) && providerStart === storedStart, 409,
    "Jadwal Regular v1 berubah. Muat ulang pilihan.", "SPORTSBOOK_PROVIDER_SCHEDULE_CHANGED");
  assert(providerStart - nowMs > KICKOFF_CUTOFF_MINUTES * 60_000, 409,
    "Taruhan ditutup lima menit sebelum kick-off.", "SPORTSBOOK_KICKOFF_CUTOFF");
  assert(market.key === leg.providerMarketKey && market.live === false, 409,
    "Market HT Regular v1 tidak tersedia atau sudah live.", "SPORTSBOOK_PROVIDER_MARKET_CLOSED");

  const book = market.books.find(item => item.id === leg.providerBookId && item.removed !== true);
  assert(book, 409, "Bookmaker Regular v1 sudah tidak menyediakan market HT.", "SPORTSBOOK_PROVIDER_BOOK_REMOVED");
  const outcome = book.outcomes.find(item => item.selectionKey === leg.providerSelectionKey);
  assert(outcome && Number.isFinite(outcome.oddsDecimal) && outcome.oddsDecimal > 1, 409,
    "Outcome HT Regular v1 tidak tersedia.", "SPORTSBOOK_PROVIDER_OUTCOME_REMOVED");
  assert(String(outcome.type || "").toUpperCase() === String(storedRow.outcome_type || "").toUpperCase() &&
    String(outcome.fieldId) === String(storedRow.field_id), 409,
    "Identitas outcome HT Regular v1 berubah.", "SPORTSBOOK_PROVIDER_OUTCOME_TYPE_CHANGED");
  const providerOddsMicros = decimalOddsToMicros(String(outcome.oddsDecimal));
  const storedOddsMicros = decimalOddsToMicros(storedRow.odds_decimal);
  assert(providerOddsMicros === leg.expectedOddsMicros && providerOddsMicros === storedOddsMicros, 409,
    "Odds HT Regular v1 berubah atau tidak cocok dengan snapshot.", "SPORTSBOOK_PRICE_CHANGED");

  return {
    odds:String(outcome.oddsDecimal),
    lineValue:null,
    providerGeneratedAt:market.providerGeneratedAt,
    providerTimestampSource:market.providerTimestampSource,
    verifiedAt:new Date(nowMs).toISOString()
  };
}

function regularV1TicketValidationKey(leg, storedRow) {
  const identity = JSON.stringify({
    eventId:leg.providerEventId,
    scheduledAt:String(storedRow.scheduled_at),
    marketKey:leg.providerMarketKey,
    bookmakerId:leg.providerBookId,
    selectionKey:leg.providerSelectionKey,
    fieldId:String(storedRow.field_id),
    outcomeType:String(storedRow.outcome_type),
    odds:String(storedRow.odds_decimal),
    expectedOddsMicros:String(leg.expectedOddsMicros),
    mappingVersion:String(storedRow.mapping_version ?? "")
  });
  return REGULAR_V1_TICKET_VALIDATION_PREFIX +
    createHash("sha256").update(identity).digest("hex");
}

function isFreshRegularV1TicketValidation(value, leg, now) {
  const verifiedAt = Date.parse(String(value?.verifiedAt || ""));
  const generatedAt = Date.parse(String(value?.providerGeneratedAt || ""));
  if (value?.state !== "verified" ||
      !Number.isFinite(verifiedAt) || verifiedAt > now + 60_000 || now - verifiedAt > REGULAR_V1_TICKET_VALIDATION_TTL_SECONDS * 1000 ||
      !Number.isFinite(generatedAt) || generatedAt > now + 60_000 || now - generatedAt > 120_000) {
    return false;
  }
  try {
    return decimalOddsToMicros(String(value.odds)) === leg.expectedOddsMicros;
  } catch {
    return false;
  }
}

export async function withRegularV1TicketValidationCache(
  redisClient, leg, storedRow, validate, { requestTimeoutMs = 15_000 } = {}
) {
  if (!redisClient || typeof redisClient.get !== "function" ||
      typeof redisClient.set !== "function" || typeof redisClient.eval !== "function" ||
      typeof validate !== "function" || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new AppError(503, "Cache validasi HT tidak tersedia; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
  }

  const cacheKey = regularV1TicketValidationKey(leg, storedRow);
  const lockKey = cacheKey + ":lock";
  const lockTtlMs = Math.max(30_000, requestTimeoutMs + 5_000);
  const readCached = async () => {
    let raw;
    try {
      raw = await redisClient.get(cacheKey);
    } catch {
      throw new AppError(503, "Cache validasi HT tidak dapat dibaca; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
    }
    if (!raw) return null;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    if (value?.state === "failed") {
      const code = typeof value.code === "string" && /^SPORTSBOOK_(?:PROVIDER|REGULAR_V1)_[A-Z0-9_]+$/.test(value.code)
        ? value.code : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
      throw new AppError(503, "Harga HT tidak dapat diverifikasi langsung. Coba kembali setelah jeda aman.", code);
    }
    return isFreshRegularV1TicketValidation(value, leg, Date.now()) ? value : null;
  };

  const deadline = Date.now() + lockTtlMs + 1_000;
  while (true) {
    const cached = await readCached();
    if (cached) return cached;
    const token = randomUUID();
    let acquired;
    try {
      acquired = await redisClient.set(lockKey, token, { NX:true, PX:lockTtlMs });
    } catch {
      throw new AppError(503, "Lock validasi HT tidak tersedia; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
    }
    if (acquired) {
      try {
        const secondCheck = await readCached();
        if (secondCheck) return secondCheck;
        let value;
        try {
          value = { state:"verified", ...await validate() };
        } catch (error) {
          const code = typeof error?.code === "string" && /^SPORTSBOOK_(?:PROVIDER|REGULAR_V1)_[A-Z0-9_]+$/.test(error.code)
            ? error.code : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
          await redisClient.set(cacheKey, JSON.stringify({ state:"failed", code }), { EX:60 });
          throw error;
        }
        if (!isFreshRegularV1TicketValidation(value, leg, Date.now())) {
          throw new AppError(503, "Respons validasi HT kedaluwarsa; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_DATA_STALE");
        }
        try {
          await redisClient.set(cacheKey, JSON.stringify(value), { EX:REGULAR_V1_TICKET_VALIDATION_TTL_SECONDS });
        } catch {
          throw new AppError(503, "Hasil validasi HT tidak dapat disimpan dengan aman.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
        }
        return value;
      } finally {
        await redisClient.eval(
          "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
          { keys:[lockKey], arguments:[token] }
        );
      }
    }
    if (Date.now() >= deadline) {
      throw new AppError(503, "Validasi HT lain masih berjalan; taruhan ditolak dengan aman.", "SPORTSBOOK_REGULAR_V1_VALIDATION_BUSY");
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

export function verifyProviderBetPrice(providerPayload, leg, storedRow, nowMs = Date.now(), maxProviderAgeSeconds = 300) {
  let normalized;
  try {
    normalized = normalizeEventMarkets(providerPayload, new Date(nowMs).toISOString());
  } catch {
    throw new AppError(503, "Respons revalidasi Sportradar tidak valid.", "SPORTSBOOK_PROVIDER_RESPONSE_INVALID");
  }
  const providerGeneratedAtMs = Date.parse(String(normalized.providerGeneratedAt || ""));
  if (!Number.isSafeInteger(maxProviderAgeSeconds) || maxProviderAgeSeconds < 1 ||
      !Number.isFinite(providerGeneratedAtMs) ||
      providerGeneratedAtMs > nowMs + 60_000 ||
      nowMs - providerGeneratedAtMs > maxProviderAgeSeconds * 1000) {
    throw new AppError(503, "Timestamp data Sportradar tidak valid atau sudah kedaluwarsa.", "SPORTSBOOK_PROVIDER_DATA_STALE");
  }
  const event = normalized.event;
  assert(event.id === leg.providerEventId, 503,
    "Sportradar mengembalikan pertandingan yang berbeda.", "SPORTSBOOK_PROVIDER_EVENT_MISMATCH");
  assert(event.startTimeConfirmed === true, 409,
    "Jadwal pertandingan belum dikonfirmasi Sportradar.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(!event.replacedBy, 409,
    "Pertandingan telah digantikan oleh event Sportradar lain.", "SPORTSBOOK_EVENT_REPLACED");
  assert(String(event.status || "").toLowerCase() === "not_started", 409,
    "Status pertandingan dari Sportradar tidak mengizinkan taruhan prematch.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  const providerStart = Date.parse(String(event.scheduled || ""));
  const storedStart = new Date(storedRow.scheduled_at).getTime();
  assert(Number.isFinite(providerStart) && providerStart === storedStart, 409,
    "Jadwal pertandingan berubah di Sportradar. Muat ulang pilihan.", "SPORTSBOOK_PROVIDER_SCHEDULE_CHANGED");
  assert(providerStart - nowMs > KICKOFF_CUTOFF_MINUTES * 60_000, 409,
    "Taruhan ditutup lima menit sebelum kick-off.", "SPORTSBOOK_KICKOFF_CUTOFF");

  const market = normalized.markets.find(item => item.key === leg.providerMarketKey);
  assert(market && market.id === storedRow.provider_market_id && market.live === false, 409,
    "Market tidak tersedia atau sudah live menurut Sportradar.", "SPORTSBOOK_PROVIDER_MARKET_CLOSED");
  const storedSpecifiers = String(storedRow.market_payload?.specifiers ?? "");
  const providerSpecifiers = String(market.specifiers ?? "");
  assert(providerSpecifiers === storedSpecifiers, 409,
    "Specifier market berubah di Sportradar.", "SPORTSBOOK_PROVIDER_MARKET_SPECIFIER_CHANGED");
  const book = market.books.find(item => item.id === leg.providerBookId && item.removed !== true);
  assert(book, 409, "Bookmaker sudah tidak menyediakan market ini.", "SPORTSBOOK_PROVIDER_BOOK_REMOVED");
  const outcome = book.outcomes.find(item => item.selectionKey === leg.providerSelectionKey && item.removed !== true);
  assert(outcome && Number.isFinite(outcome.oddsDecimal) && outcome.oddsDecimal > 1, 409,
    "Outcome sudah tidak tersedia di Sportradar.", "SPORTSBOOK_PROVIDER_OUTCOME_REMOVED");
  assert(String(outcome.type || "").toUpperCase() === String(storedRow.outcome_type || "").toUpperCase(), 409,
    "Jenis outcome berubah di Sportradar.", "SPORTSBOOK_PROVIDER_OUTCOME_TYPE_CHANGED");
  const providerOddsMicros = decimalOddsToMicros(String(outcome.oddsDecimal));
  assert(providerOddsMicros === leg.expectedOddsMicros, 409,
    "Harga odds berubah di Sportradar. Periksa harga terbaru sebelum mengirim tiket.", "SPORTSBOOK_PRICE_CHANGED");
  const providerLine = outcome.line == null ? null : Number(outcome.line);
  const storedLine = storedRow.line_value == null ? null : Number(storedRow.line_value);
  assert(providerLine === storedLine, 409,
    "Line handicap/total berubah di Sportradar. Periksa pilihan terbaru.", "SPORTSBOOK_SETTLEMENT_LINE_CHANGED");
  const storedOddsMicros = decimalOddsToMicros(storedRow.odds_decimal);
  assert(providerOddsMicros === storedOddsMicros, 409,
    "Harga Sportradar tidak cocok dengan snapshot sportsbook.", "SPORTSBOOK_PROVIDER_SNAPSHOT_MISMATCH");
  return {
    odds: String(outcome.oddsDecimal),
    lineValue: outcome.line == null ? null : String(outcome.line),
    providerGeneratedAt: normalized.providerGeneratedAt,
    providerTimestampSource:"response.generated_at",
    verifiedAt: new Date(nowMs).toISOString()
  };
}

function createTicketProviderClient(redis, env) {
  let config;
  try {
    config = loadSportsbookConfig(env);
  } catch (error) {
    throw new AppError(503, "Konfigurasi koneksi atau kuota Sportradar tidak lengkap.", "SPORTSBOOK_PROVIDER_CONFIG_INVALID");
  }
  return new SportradarClient(config, {
    beforeRequest: async () => {
      await waitForSportradarRequestSlot(redis);
      await reserveSportradarCall(redis, config, Date.now(), { purpose: "bet" });
    },
    onRateLimit: ({ retryAfter }) => applySportradarRateLimitCooldown(redis, retryAfter)
  });
}

function createRegularV1TicketProviderClient(redis, env) {
  let config;
  try {
    config = loadRegularV1Config(env);
  } catch {
    throw new AppError(503, "Konfigurasi kuota dan akses Regular v1 Trial tidak valid.", "SPORTSBOOK_REGULAR_V1_CONFIG_INVALID");
  }
  if (!config.enabled) {
    throw new AppError(503, "Feed HT Regular v1 belum diaktifkan dengan baseline kuota terverifikasi.", "SPORTSBOOK_REGULAR_V1_DISABLED");
  }
  return new SportradarClient({
    apiKey:config.apiKey,
    regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:config.providerQuotaPer30Days,
    initialCallsUsed30Days:config.initialCallsUsed30Days,
    requestTimeoutMs:config.requestTimeoutMs
  },{
    beforeRequest:async()=>{
      await waitForRegularV1Request(redis);
      await reserveRegularV1Call(redis,config,Date.now(),{purpose:"bet"});
    },
    onRateLimit:({retryAfter})=>applyRegularV1RateLimitCooldown(redis,retryAfter)
  });
}

async function revalidateBetPriceWithProvider(providerClient, leg, storedRow, nowMs, env, redisClient) {
  if (leg.providerMarketKey.startsWith("regular-v1:")) {
    return withRegularV1TicketValidationCache(redisClient, leg, storedRow, async () => {
      let result;
      try {
        result = await providerClient.getRegularSportEventMarkets(leg.providerEventId);
      } catch (error) {
        const code = error?.code === "SPORTRADAR_RATE_LIMITED" ? "SPORTSBOOK_PROVIDER_RATE_LIMITED"
          : error?.code === "REGULAR_V1_BET_REVALIDATION_QUOTA_EXHAUSTED" ||
            error?.code === "REGULAR_V1_30_DAY_QUOTA_EXHAUSTED"
            ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED" : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
        throw new AppError(503, "Harga HT tidak dapat diverifikasi langsung oleh Regular v1. Taruhan ditolak.", code);
      }
      return verifyRegularV1BetPrice(result.body,leg,storedRow,Date.now());
    }, { requestTimeoutMs:providerClient?.config?.requestTimeoutMs ?? 15_000 });
  }
  let result;
  try {
    result = await providerClient.getSportEventMarkets(leg.providerEventId, { live: false });
  } catch (error) {
    const code = error?.code === "SPORTRADAR_RATE_LIMITED" ? "SPORTSBOOK_PROVIDER_RATE_LIMITED"
      : ["SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", "SPORTRADAR_BET_REVALIDATION_BUDGET_EXHAUSTED"].includes(error?.code) ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED"
        : error?.code === "SPORTRADAR_HOURLY_QUOTA_EXHAUSTED" ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED"
          : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
    throw new AppError(503, "Tidak dapat memverifikasi harga langsung ke Sportradar. Taruhan ditolak.", code);
  }
  return verifyProviderBetPrice(result.body, leg, storedRow, Date.now(), safeIntegerEnv(env, "SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS"));
}

export async function createSportsbookTicket(session, input, { redis, env = process.env, ip = "", providerClient = null } = {}) {
  const stake = input?.stake;
  assert(Array.isArray(input?.legs) && input.legs.length >= 1 && input.legs.length <= MAX_LEGS,
    400, "Jumlah pilihan taruhan tidak valid.", "SPORTSBOOK_LEGS_INVALID");
  const ticketLimits = getSportsbookTicketLimits(env, input.legs.length);
  validateStakeBounds(stake, ticketLimits.minStakeIdr, ticketLimits.maxStakeIdr, ticketLimits.label);
  const maxPayout = ticketLimits.maxPayoutIdr;
  const idempotencyKey = String(input?.idempotencyKey || "").trim();
  assert(/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey), 400,
    "Idempotency key wajib unik dan valid.", "SPORTSBOOK_IDEMPOTENCY_KEY_INVALID");
  const legs = input.legs.map(normalizeSportsbookLegInput);
  const eventIds = legs.map(leg => leg.providerEventId);
  assert(new Set(eventIds).size === eventIds.length, 400,
    "Satu tiket tidak boleh memuat dua pilihan dari pertandingan yang sama.", "SPORTSBOOK_DUPLICATE_EVENT");
  const fingerprint = requestFingerprint(stake, legs);
  const prior = await query(`
    SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
           balance_before,balance_after,metadata
    FROM sportsbook_v2_tickets
    WHERE member_id = $1 AND idempotency_key = $2
  `, [session.userId, idempotencyKey]);
  if (prior.rows[0]) return mapExistingTicket(prior.rows[0], fingerprint);

  // Idempotent replays return the already-committed ticket without requiring
  // live provider/feed readiness. This path is read-only and cannot debit again.
  const readiness = await getSportsbookBetAcceptanceReadiness({ redis, env });
  if (!readiness.enabled) {
    throw new AppError(503, "Penerimaan taruhan sportsbook belum siap atau sedang dihentikan demi keamanan.", "SPORTSBOOK_BET_ACCEPTANCE_NOT_READY", readiness);
  }

  // Read the exact stored selection, then verify it directly against Sportradar
  // before opening the financial transaction. Provider latency never holds DB locks.
  const dbClock = await query("SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms");
  const preflightNowMs = Number(dbClock.rows[0].now_ms);
  const preflight = [];
  for (const leg of legs) preflight.push(await loadBettablePrice(query, leg, preflightNowMs, env));
  let v2Client = providerClient && typeof providerClient.getSportEventMarkets === "function"
    ? providerClient : null;
  let regularV1Client = providerClient && typeof providerClient.getRegularSportEventMarkets === "function"
    ? providerClient : null;
  const providerChecks = [];
  for (let index = 0; index < legs.length; index += 1) {
    const leg = legs[index];
    const isRegularV1 = leg.providerMarketKey.startsWith("regular-v1:");
    if (isRegularV1 && !regularV1Client) regularV1Client = createRegularV1TicketProviderClient(redis,env);
    if (!isRegularV1 && !v2Client) v2Client = createTicketProviderClient(redis,env);
    providerChecks.push(await revalidateBetPriceWithProvider(
      isRegularV1 ? regularV1Client : v2Client,
      leg,preflight[index].row,Date.now(),env,redis
    ));
  }

  const ticketId = randomUUID();
  const invoice = `SB-${Date.now()}-${ticketId.slice(0, 8).toUpperCase()}`;

  return tx(async client => {
    const existing = await client.query(`
      SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
             balance_before,balance_after,metadata
      FROM sportsbook_v2_tickets
      WHERE member_id = $1 AND idempotency_key = $2
      FOR UPDATE
    `, [session.userId, idempotencyKey]);
    if (existing.rows[0]) return mapExistingTicket(existing.rows[0], fingerprint);

    const account = await memberAccount(client, session.userId, true);
    const dbTime = await client.query("SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms");
    const nowMs = Number(dbTime.rows[0].now_ms);
    const resolved = [];
    for (let index = 0; index < legs.length; index += 1) {
      const current = await loadBettablePrice(client, legs[index], nowMs, env);
      const before = preflight[index].row;
      assert(current.row.odds_decimal === before.odds_decimal &&
        new Date(current.row.scheduled_at).getTime() === new Date(before.scheduled_at).getTime() &&
        current.row.event_status === before.event_status &&
        current.row.start_time_confirmed === before.start_time_confirmed &&
        current.row.replaced_by === before.replaced_by &&
        current.row.market_active === before.market_active &&
        current.row.price_active === before.price_active &&
        current.row.is_live === before.is_live &&
        current.row.provider_market_key === before.provider_market_key &&
        current.row.provider_market_id === before.provider_market_id &&
        current.row.provider_book_id === before.provider_book_id &&
        current.row.provider_selection_key === before.provider_selection_key &&
        current.row.outcome_type === before.outcome_type &&
        current.row.line_value === before.line_value &&
        String(current.row.market_payload?.specifiers ?? "") === String(before.market_payload?.specifiers ?? "") &&
        current.outcomeCode === preflight[index].outcomeCode &&
        current.row.mapping_version === before.mapping_version,
      409, "Snapshot atau mapping berubah selama verifikasi provider. Kirim ulang tiket dengan odds terbaru.", "SPORTSBOOK_PROVIDER_SNAPSHOT_CHANGED");
      assert(decimalOddsToMicros(providerChecks[index].odds) === decimalOddsToMicros(current.odds), 409,
        "Harga provider tidak cocok dengan snapshot saat tiket diproses.", "SPORTSBOOK_PROVIDER_SNAPSHOT_MISMATCH");
      resolved.push(current);
    }

    const amounts = calculateSportsbookBetAmounts(stake, resolved.map(item => item.odds), maxPayout, ticketLimits.label);
    const metadata = {
      requestFingerprint: fingerprint,
      provider: [...new Set(resolved.map(item => item.providerProduct))].length === 1
        ? resolved[0].providerProduct : "mixed-sportradar-products",
      providerProducts: [...new Set(resolved.map(item => item.providerProduct))],
      priceVerifiedBy: "sportradar-synchronous-source-specific-sport-event-markets",
      providerVerifiedAt: providerChecks.map(check => check.verifiedAt),
      providerGeneratedAt: providerChecks.map(check => check.providerGeneratedAt),
      providerTimestampProvenance: providerChecks.map(check => check.providerTimestampSource ?? null),
      acceptedIp: String(ip || "").slice(0, 64),
      acceptedLegCount: resolved.length
    };
    const inserted = await client.query(`
      INSERT INTO sportsbook_v2_tickets(
        id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
        balance_before,balance_after,metadata
      ) VALUES($1,$2,$3,$4,$5,$6,'OPEN',$7,$8,$8,$9::jsonb)
      ON CONFLICT(member_id,idempotency_key) DO NOTHING
      RETURNING id
    `, [
      ticketId, invoice, session.userId, stake, amounts.totalOdds,
      amounts.potentialPayout, idempotencyKey, Number(account.current_balance), JSON.stringify(metadata)
    ]);
    if (!inserted.rowCount) {
      const duplicate = await client.query(`
        SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
               balance_before,balance_after,metadata
        FROM sportsbook_v2_tickets
        WHERE member_id = $1 AND idempotency_key = $2
        FOR UPDATE
      `, [session.userId, idempotencyKey]);
      assert(duplicate.rows[0], 409, "Idempotency collision; ulangi dengan key baru.", "SPORTSBOOK_IDEMPOTENCY_CONFLICT");
      return mapExistingTicket(duplicate.rows[0], fingerprint);
    }

    await enforceResponsiblePlay(session.userId, {
      kind: "BET", amount: stake, client, sessionCreatedAt: session.createdAt
    });

    for (let index = 0; index < resolved.length; index += 1) {
      const { row, outcomeCode } = resolved[index];
      await client.query(`
        INSERT INTO sportsbook_v2_ticket_legs(
          id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
          provider_market_name,provider_book_id,provider_book_name,provider_selection_key,
          provider_outcome_name,provider_outcome_type,provider_product,accepted_odds,source_updated_at,
          price_received_at,market_code,outcome_code,settlement_rule,mapping_version,line_value,period_code
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      `, [
        randomUUID(), ticketId, index + 1, row.provider_event_id, row.provider_market_key,
        row.provider_market_id, row.market_name, row.provider_book_id, row.provider_book_name,
        row.provider_selection_key, row.outcome_name, row.outcome_type,
        row.provider_product, row.odds_decimal, row.source_updated_at, row.received_at, row.market_code,
        outcomeCode, row.settlement_rule, row.mapping_version, row.line_value,
        row.period_code
      ]);
    }

    const ledger = await postTransfer(client, {
      memberId: session.userId,
      systemCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      memberDelta: -stake,
      type: "SPORTSBOOK_BET_PLACED",
      referenceType: "SPORTSBOOK_TICKET",
      referenceId: ticketId,
      idempotencyKey: `sportsbook:ticket:${ticketId}:placed`,
      metadata: { invoice, stake, totalOdds: amounts.totalOdds, potentialPayout: amounts.potentialPayout },
      actorId: session.userId
    });
    assert(ledger.duplicate !== true && ledger.transactionId, 500,
      "Ledger mendeteksi transaksi duplikat yang tidak diharapkan.", "SPORTSBOOK_LEDGER_IDEMPOTENCY_CONFLICT");

    // Stake is held from the member; the additional potential profit is reserved
    // from a separately funded risk account before the ticket can be accepted.
    const profitReserve = amounts.potentialPayout - stake;
    if (profitReserve > 0) {
      let reserve;
      try {
        reserve = await postSystemTransfer(client, {
          fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
          toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          amount: profitReserve,
          type: "SPORTSBOOK_PAYOUT_RESERVE",
          referenceType: "SPORTSBOOK_TICKET",
          referenceId: ticketId,
          idempotencyKey: `sportsbook:ticket:${ticketId}:reserve`,
          metadata: { invoice, stake, potentialPayout: amounts.potentialPayout, profitReserve },
          actorId: session.userId,
          requireFromAvailable: true
        });
      } catch (error) {
        if (error?.code === "SYSTEM_ACCOUNT_INSUFFICIENT") {
          throw new AppError(503, "Cadangan risiko sportsbook tidak mencukupi. Tiket tidak diterima dan saldo tidak dipotong.", "SPORTSBOOK_RISK_RESERVE_INSUFFICIENT");
        }
        throw error;
      }
      assert(reserve.duplicate !== true && reserve.transactionId, 500,
        "Dana risk reserve tidak berhasil dikunci.", "SPORTSBOOK_RISK_RESERVE_FAILED");
    }

    const ticketUpdate = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET ledger_transaction_id=$1,balance_before=$2,balance_after=$3
      WHERE id=$4 AND status='OPEN'
      RETURNING id
    `, [ledger.transactionId, ledger.before, ledger.after, ticketId]);
    assert(ticketUpdate.rowCount === 1, 500,
      "Status tiket berubah saat transaksi diterima.", "SPORTSBOOK_TICKET_STATE_CONFLICT");
    await audit({
      actorId: session.userId, actorRole: "MEMBER", action: "SPORTSBOOK_BET_ACCEPTED",
      targetType: "SPORTSBOOK_TICKET", targetId: ticketId,
      details: { invoice, stake, totalOdds: amounts.totalOdds, potentialPayout: amounts.potentialPayout, legs: resolved.length },
      ip, client
    });

    return {
      id: ticketId, invoice, stake, totalOdds: amounts.totalOdds,
      potentialPayout: amounts.potentialPayout, status: "OPEN",
      ledgerTransactionId: ledger.transactionId,
      balanceBefore: ledger.before, balanceAfter: ledger.after, duplicate: false
    };
  });
}

export const __sportsbookBetting = {
  FEED_STATUS_KEY, SNAPSHOT_KEY,
  SOCCER_STATUS_KEY, SOCCER_HEARTBEAT_KEY,
  SETTLEMENT_STATUS_KEY, SETTLEMENT_HEARTBEAT_KEY,
  ODDS_SCALE, MAX_LEGS, PROVIDER_PRODUCT, KICKOFF_CUTOFF_MINUTES, validateStakeBounds, getSportsbookBetAcceptanceReadiness, getSportsbookTicketLimits
};


export async function listMemberSportsbookTickets(memberId, { limit = 20, offset = 0 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
  const safeOffset = Number.isInteger(offset) ? Math.max(0, offset) : 0;
  const result = await query(`
    SELECT t.id,t.invoice,t.stake,t.total_odds::text AS total_odds,
           t.potential_payout,t.status,t.accepted_at,t.settled_at,
           t.review_required,t.review_reason,
           COALESCE(jsonb_agg(jsonb_build_object(
             'eventId',l.provider_event_id,
             'home',e.home_name,
             'away',e.away_name,
             'scheduledAt',e.scheduled_at,
             'market',l.provider_market_name,
             'bookmaker',l.provider_book_name,
             'selection',l.provider_outcome_name,
             'outcomeType',l.provider_outcome_type,
             'lineValue',l.line_value,
             'periodCode',l.period_code,
             'acceptedOdds',l.accepted_odds::text,
             'resultStatus',l.result_status
           ) ORDER BY l.leg_no) FILTER (WHERE l.id IS NOT NULL),'[]'::jsonb) AS legs
    FROM sportsbook_v2_tickets t
    LEFT JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    LEFT JOIN sportsbook_v2_events e ON e.provider_event_id=l.provider_event_id
    WHERE t.member_id=$1
    GROUP BY t.id
    ORDER BY t.accepted_at DESC
    LIMIT $2 OFFSET $3
  `, [memberId, safeLimit, safeOffset]);
  return { tickets: result.rows, limit: safeLimit, offset: safeOffset };
}

             THEN split_part(split_part(p.provider_selection_key,'|',1),':',2)
             ELSE NULL END AS field_id,
           p.outcome_type, p.outcome_name,
           p.odds_decimal::text AS odds_decimal, p.line_value, p.is_active AS price_active,
           COALESCE(p.source_updated_at,m.provider_generated_at) AS source_updated_at, p.received_at,
           mapped.market_code, mapped.settlement_rule, mapped.mapping_status,
           mapped.mapping_version, mapped.period_code, mapped.outcomes,
           mapped.mapping_count
    FROM sportsbook_v2_events e
    JOIN sportsbook_v2_markets m
      ON m.provider_event_id = e.provider_event_id
    JOIN sportsbook_v2_prices p
      ON p.provider_event_id = m.provider_event_id
     AND p.provider_market_key = m.provider_market_key
    LEFT JOIN LATERAL (
      SELECT pm.provider_product, pm.market_code, catalog.settlement_rule, pm.mapping_status,
             pm.mapping_version, pm.period_code, pm.outcomes,
             COUNT(*) OVER() AS mapping_count
      FROM sportsbook_v2_provider_market_mappings pm
      JOIN sportsbook_v2_market_catalog catalog
        ON catalog.market_code = pm.market_code
       AND catalog.enabled = TRUE
      WHERE pm.provider_product = $5
        AND pm.sport_id = e.sport_id
        AND pm.provider_market_id = m.provider_market_id
        AND regexp_replace(lower(pm.provider_market_name),'[^a-z0-9]+','','g') =
            regexp_replace(lower(m.market_name),'[^a-z0-9]+','','g')
        AND pm.period_code=$6
        AND pm.mapping_status = 'VERIFIED'
        AND pm.enabled = TRUE
        AND COALESCE(pm.provider_definition->>'specifiers', '') =
            COALESCE(m.provider_payload->>'specifiers', '')
    ) mapped ON TRUE
    WHERE e.provider_event_id = $1
      AND m.provider_market_key = $2
      AND p.provider_book_id = $3
      AND p.provider_selection_key = $4
    FOR SHARE OF e, m, p
  `, [
    leg.providerEventId, leg.providerMarketKey, leg.providerBookId,
    leg.providerSelectionKey, providerProduct, periodCode
  ]);
  assert(result.rows.length >= 1, 409,
    "Harga pilihan sudah berubah atau tidak tersedia. Muat ulang odds.", "SPORTSBOOK_PRICE_UNAVAILABLE");
  const row = result.rows[0];
  if (regularV1) {
    assert(row.provider_market_id === "102" && row.market_name === "1x2_half_time" &&
      row.provider_market_key === "regular-v1:102|1x2_half_time" &&
      row.period_code === "HT" && row.provider_product === "oddscomparison-regular-v1",
    409, "Identitas market Regular v1 HT tidak cocok.", "SPORTSBOOK_REGULAR_V1_MARKET_IDENTITY_INVALID");
    assert(row.source_updated_at != null, 409,
      "Timestamp provider Regular v1 tidak tersedia; HT tidak dapat diterima.", "SPORTSBOOK_REGULAR_V1_TIMESTAMP_MISSING");
  }
  if (Number(row.mapping_count || 0) > 1 || result.rows.length > 1) {
    throw new AppError(409, "Mapping market ambigu; taruhan ditahan untuk pemeriksaan operator.", "SPORTSBOOK_MARKET_MAPPING_AMBIGUOUS");
  }
  assert(row.market_code && row.mapping_status === "VERIFIED", 409,
    "Market belum memiliki mapping settlement resmi yang diverifikasi.", "SPORTSBOOK_MARKET_UNMAPPED");
  const settlementContract = SUPPORTED_SETTLEMENT_CONTRACTS[String(row.market_code || "")];
  assert(settlementContract && settlementContract.rule === row.settlement_rule,
    409, "Market ini belum didukung oleh evaluator settlement aktif.", "SPORTSBOOK_SETTLEMENT_RULE_UNSUPPORTED");
  assert(String(row.sport_id) === "sr:sport:1", 409,
    "Jenis olahraga ini belum diaktifkan untuk taruhan.", "SPORTSBOOK_SPORT_UNSUPPORTED");
  const outcomeMap = row.outcomes && typeof row.outcomes === "object" ? row.outcomes : {};
  const outcomeCode = outcomeMap[String(row.outcome_type || "").toUpperCase()];
  assert(typeof outcomeCode === "string" && settlementContract.outcomes.includes(outcomeCode),
    409, "Outcome belum memiliki mapping settlement yang diverifikasi.", "SPORTSBOOK_OUTCOME_UNMAPPED");
  const lineValue = row.line_value == null ? null : String(row.line_value);
  if (settlementContract.requiresLine) {
    const lineNumber = Number(lineValue);
    assert(lineValue !== null && Number.isFinite(lineNumber) && Number.isInteger(lineNumber * 4),
      409, "Line market tidak valid untuk settlement Asian Handicap/Total.", "SPORTSBOOK_SETTLEMENT_LINE_INVALID");
  }
  assert(row.market_active === true && row.price_active === true && row.is_live === false,
    409, "Market atau harga sudah ditutup.", "SPORTSBOOK_MARKET_NOT_OPEN");
  const eventStatus = String(row.event_status || "").toLowerCase();
  assert(["not_started", "scheduled"].includes(eventStatus), 409,
    "Status pertandingan tidak mengizinkan taruhan prematch.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  assert(row.scheduled_at && new Date(row.scheduled_at).getTime() > nowMs, 409,
    "Jadwal pertandingan sudah dimulai atau tidak valid.", "SPORTSBOOK_EVENT_STARTED");
  // The stored snapshot is a lookup/mapping reference only. Its ingestion
  // age must not reject a ticket when the exact selection is revalidated
  // against the live provider immediately afterwards.
  assert(row.start_time_confirmed === true, 409,
    "Jadwal belum dikonfirmasi oleh Sportradar.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(!row.replaced_by, 409,
    "Pertandingan telah digantikan oleh event provider lain.", "SPORTSBOOK_EVENT_REPLACED");

  const storedOddsMicros = decimalOddsToMicros(row.odds_decimal);
  assert(storedOddsMicros === leg.expectedOddsMicros, 409,
    "Harga odds berubah. Periksa harga terbaru sebelum mengirim tiket.", "SPORTSBOOK_PRICE_CHANGED");


  return { row, outcomeCode, odds: row.odds_decimal, lineValue, periodCode: row.period_code, providerProduct };
}


export function verifyRegularV1BetPrice(providerPayload, leg, storedRow, nowMs = Date.now()) {
  let normalized;
  try {
    normalized = normalizeRegularV1SportEventMarkets(providerPayload, new Date(nowMs).toISOString());
  } catch {
    throw new AppError(503, "Respons revalidasi Regular v1 tidak valid.", "SPORTSBOOK_PROVIDER_RESPONSE_INVALID");
  }
  const event = normalized;
  const market = event.markets.find(item =>
    item.providerProduct === "oddscomparison-regular-v1" &&
    item.id === "102" && item.name === "1x2_half_time"
  );
  const providerTimestampMs = Date.parse(String(market?.providerGeneratedAt || ""));
  if (!market || market.providerGeneratedAtInvalid === true ||
      !Number.isFinite(providerTimestampMs) ||
      providerTimestampMs > nowMs + 60_000 || nowMs - providerTimestampMs > 120_000) {
    throw new AppError(503, "generated_at Regular v1 tidak tersedia atau lebih lama dari batas 120 detik.", "SPORTSBOOK_REGULAR_V1_DATA_STALE");
  }
  assert(event.id === leg.providerEventId, 503,
    "Regular v1 mengembalikan pertandingan yang berbeda.", "SPORTSBOOK_PROVIDER_EVENT_MISMATCH");
  assert(event.startTimeConfirmed === true && !event.replacedBy, 409,
    "Jadwal Regular v1 belum dikonfirmasi atau event telah diganti.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(String(event.status || "").toLowerCase() === "not_started", 409,
    "Pertandingan tidak lagi berstatus prematch menurut Regular v1.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  const providerStart = Date.parse(String(event.scheduled || ""));
  const storedStart = new Date(storedRow.scheduled_at).getTime();
  assert(Number.isFinite(providerStart) && providerStart === storedStart, 409,
    "Jadwal Regular v1 berubah. Muat ulang pilihan.", "SPORTSBOOK_PROVIDER_SCHEDULE_CHANGED");
  assert(providerStart - nowMs > KICKOFF_CUTOFF_MINUTES * 60_000, 409,
    "Taruhan ditutup lima menit sebelum kick-off.", "SPORTSBOOK_KICKOFF_CUTOFF");
  assert(market.key === leg.providerMarketKey && market.live === false, 409,
    "Market HT Regular v1 tidak tersedia atau sudah live.", "SPORTSBOOK_PROVIDER_MARKET_CLOSED");

  const book = market.books.find(item => item.id === leg.providerBookId && item.removed !== true);
  assert(book, 409, "Bookmaker Regular v1 sudah tidak menyediakan market HT.", "SPORTSBOOK_PROVIDER_BOOK_REMOVED");
  const outcome = book.outcomes.find(item => item.selectionKey === leg.providerSelectionKey);
  assert(outcome && Number.isFinite(outcome.oddsDecimal) && outcome.oddsDecimal > 1, 409,
    "Outcome HT Regular v1 tidak tersedia.", "SPORTSBOOK_PROVIDER_OUTCOME_REMOVED");
  assert(String(outcome.type || "").toUpperCase() === String(storedRow.outcome_type || "").toUpperCase() &&
    String(outcome.fieldId) === String(storedRow.field_id), 409,
    "Identitas outcome HT Regular v1 berubah.", "SPORTSBOOK_PROVIDER_OUTCOME_TYPE_CHANGED");
  const providerOddsMicros = decimalOddsToMicros(String(outcome.oddsDecimal));
  const storedOddsMicros = decimalOddsToMicros(storedRow.odds_decimal);
  assert(providerOddsMicros === leg.expectedOddsMicros && providerOddsMicros === storedOddsMicros, 409,
    "Odds HT Regular v1 berubah atau tidak cocok dengan snapshot.", "SPORTSBOOK_PRICE_CHANGED");

  return {
    odds:String(outcome.oddsDecimal),
    lineValue:null,
    providerGeneratedAt:market.providerGeneratedAt,
    providerTimestampSource:market.providerTimestampSource,
    verifiedAt:new Date(nowMs).toISOString()
  };
}

function regularV1TicketValidationKey(leg, storedRow) {
  const identity = JSON.stringify({
    eventId:leg.providerEventId,
    scheduledAt:String(storedRow.scheduled_at),
    marketKey:leg.providerMarketKey,
    bookmakerId:leg.providerBookId,
    selectionKey:leg.providerSelectionKey,
    fieldId:String(storedRow.field_id),
    outcomeType:String(storedRow.outcome_type),
    odds:String(storedRow.odds_decimal),
    expectedOddsMicros:String(leg.expectedOddsMicros),
    mappingVersion:String(storedRow.mapping_version ?? "")
  });
  return REGULAR_V1_TICKET_VALIDATION_PREFIX +
    createHash("sha256").update(identity).digest("hex");
}

function isFreshRegularV1TicketValidation(value, leg, now) {
  const verifiedAt = Date.parse(String(value?.verifiedAt || ""));
  const generatedAt = Date.parse(String(value?.providerGeneratedAt || ""));
  if (value?.state !== "verified" ||
      !Number.isFinite(verifiedAt) || verifiedAt > now + 60_000 || now - verifiedAt > REGULAR_V1_TICKET_VALIDATION_TTL_SECONDS * 1000 ||
      !Number.isFinite(generatedAt) || generatedAt > now + 60_000 || now - generatedAt > 120_000) {
    return false;
  }
  try {
    return decimalOddsToMicros(String(value.odds)) === leg.expectedOddsMicros;
  } catch {
    return false;
  }
}

export async function withRegularV1TicketValidationCache(
  redisClient, leg, storedRow, validate, { requestTimeoutMs = 15_000 } = {}
) {
  if (!redisClient || typeof redisClient.get !== "function" ||
      typeof redisClient.set !== "function" || typeof redisClient.eval !== "function" ||
      typeof validate !== "function" || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new AppError(503, "Cache validasi HT tidak tersedia; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
  }

  const cacheKey = regularV1TicketValidationKey(leg, storedRow);
  const lockKey = cacheKey + ":lock";
  const lockTtlMs = Math.max(30_000, requestTimeoutMs + 5_000);
  const readCached = async () => {
    let raw;
    try {
      raw = await redisClient.get(cacheKey);
    } catch {
      throw new AppError(503, "Cache validasi HT tidak dapat dibaca; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
    }
    if (!raw) return null;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    if (value?.state === "failed") {
      const code = typeof value.code === "string" && /^SPORTSBOOK_(?:PROVIDER|REGULAR_V1)_[A-Z0-9_]+$/.test(value.code)
        ? value.code : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
      throw new AppError(503, "Harga HT tidak dapat diverifikasi langsung. Coba kembali setelah jeda aman.", code);
    }
    return isFreshRegularV1TicketValidation(value, leg, Date.now()) ? value : null;
  };

  const deadline = Date.now() + lockTtlMs + 1_000;
  while (true) {
    const cached = await readCached();
    if (cached) return cached;
    const token = randomUUID();
    let acquired;
    try {
      acquired = await redisClient.set(lockKey, token, { NX:true, PX:lockTtlMs });
    } catch {
      throw new AppError(503, "Lock validasi HT tidak tersedia; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
    }
    if (acquired) {
      try {
        const secondCheck = await readCached();
        if (secondCheck) return secondCheck;
        let value;
        try {
          value = { state:"verified", ...await validate() };
        } catch (error) {
          const code = typeof error?.code === "string" && /^SPORTSBOOK_(?:PROVIDER|REGULAR_V1)_[A-Z0-9_]+$/.test(error.code)
            ? error.code : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
          await redisClient.set(cacheKey, JSON.stringify({ state:"failed", code }), { EX:60 });
          throw error;
        }
        if (!isFreshRegularV1TicketValidation(value, leg, Date.now())) {
          throw new AppError(503, "Respons validasi HT kedaluwarsa; taruhan ditolak.", "SPORTSBOOK_REGULAR_V1_DATA_STALE");
        }
        try {
          await redisClient.set(cacheKey, JSON.stringify(value), { EX:REGULAR_V1_TICKET_VALIDATION_TTL_SECONDS });
        } catch {
          throw new AppError(503, "Hasil validasi HT tidak dapat disimpan dengan aman.", "SPORTSBOOK_REGULAR_V1_CACHE_UNAVAILABLE");
        }
        return value;
      } finally {
        await redisClient.eval(
          "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
          { keys:[lockKey], arguments:[token] }
        );
      }
    }
    if (Date.now() >= deadline) {
      throw new AppError(503, "Validasi HT lain masih berjalan; taruhan ditolak dengan aman.", "SPORTSBOOK_REGULAR_V1_VALIDATION_BUSY");
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

export function verifyProviderBetPrice(providerPayload, leg, storedRow, nowMs = Date.now(), maxProviderAgeSeconds = 300) {
  let normalized;
  try {
    normalized = normalizeEventMarkets(providerPayload, new Date(nowMs).toISOString());
  } catch {
    throw new AppError(503, "Respons revalidasi Sportradar tidak valid.", "SPORTSBOOK_PROVIDER_RESPONSE_INVALID");
  }
  const providerGeneratedAtMs = Date.parse(String(normalized.providerGeneratedAt || ""));
  if (!Number.isSafeInteger(maxProviderAgeSeconds) || maxProviderAgeSeconds < 1 ||
      !Number.isFinite(providerGeneratedAtMs) ||
      providerGeneratedAtMs > nowMs + 60_000 ||
      nowMs - providerGeneratedAtMs > maxProviderAgeSeconds * 1000) {
    throw new AppError(503, "Timestamp data Sportradar tidak valid atau sudah kedaluwarsa.", "SPORTSBOOK_PROVIDER_DATA_STALE");
  }
  const event = normalized.event;
  assert(event.id === leg.providerEventId, 503,
    "Sportradar mengembalikan pertandingan yang berbeda.", "SPORTSBOOK_PROVIDER_EVENT_MISMATCH");
  assert(event.startTimeConfirmed === true, 409,
    "Jadwal pertandingan belum dikonfirmasi Sportradar.", "SPORTSBOOK_SCHEDULE_UNCONFIRMED");
  assert(!event.replacedBy, 409,
    "Pertandingan telah digantikan oleh event Sportradar lain.", "SPORTSBOOK_EVENT_REPLACED");
  assert(String(event.status || "").toLowerCase() === "not_started", 409,
    "Status pertandingan dari Sportradar tidak mengizinkan taruhan prematch.", "SPORTSBOOK_EVENT_NOT_PREMATCH");
  const providerStart = Date.parse(String(event.scheduled || ""));
  const storedStart = new Date(storedRow.scheduled_at).getTime();
  assert(Number.isFinite(providerStart) && providerStart === storedStart, 409,
    "Jadwal pertandingan berubah di Sportradar. Muat ulang pilihan.", "SPORTSBOOK_PROVIDER_SCHEDULE_CHANGED");
  assert(providerStart - nowMs > KICKOFF_CUTOFF_MINUTES * 60_000, 409,
    "Taruhan ditutup lima menit sebelum kick-off.", "SPORTSBOOK_KICKOFF_CUTOFF");

  const market = normalized.markets.find(item => item.key === leg.providerMarketKey);
  assert(market && market.id === storedRow.provider_market_id && market.live === false, 409,
    "Market tidak tersedia atau sudah live menurut Sportradar.", "SPORTSBOOK_PROVIDER_MARKET_CLOSED");
  const storedSpecifiers = String(storedRow.market_payload?.specifiers ?? "");
  const providerSpecifiers = String(market.specifiers ?? "");
  assert(providerSpecifiers === storedSpecifiers, 409,
    "Specifier market berubah di Sportradar.", "SPORTSBOOK_PROVIDER_MARKET_SPECIFIER_CHANGED");
  const book = market.books.find(item => item.id === leg.providerBookId && item.removed !== true);
  assert(book, 409, "Bookmaker sudah tidak menyediakan market ini.", "SPORTSBOOK_PROVIDER_BOOK_REMOVED");
  const outcome = book.outcomes.find(item => item.selectionKey === leg.providerSelectionKey && item.removed !== true);
  assert(outcome && Number.isFinite(outcome.oddsDecimal) && outcome.oddsDecimal > 1, 409,
    "Outcome sudah tidak tersedia di Sportradar.", "SPORTSBOOK_PROVIDER_OUTCOME_REMOVED");
  assert(String(outcome.type || "").toUpperCase() === String(storedRow.outcome_type || "").toUpperCase(), 409,
    "Jenis outcome berubah di Sportradar.", "SPORTSBOOK_PROVIDER_OUTCOME_TYPE_CHANGED");
  const providerOddsMicros = decimalOddsToMicros(String(outcome.oddsDecimal));
  assert(providerOddsMicros === leg.expectedOddsMicros, 409,
    "Harga odds berubah di Sportradar. Periksa harga terbaru sebelum mengirim tiket.", "SPORTSBOOK_PRICE_CHANGED");
  const providerLine = outcome.line == null ? null : Number(outcome.line);
  const storedLine = storedRow.line_value == null ? null : Number(storedRow.line_value);
  assert(providerLine === storedLine, 409,
    "Line handicap/total berubah di Sportradar. Periksa pilihan terbaru.", "SPORTSBOOK_SETTLEMENT_LINE_CHANGED");
  const storedOddsMicros = decimalOddsToMicros(storedRow.odds_decimal);
  assert(providerOddsMicros === storedOddsMicros, 409,
    "Harga Sportradar tidak cocok dengan snapshot sportsbook.", "SPORTSBOOK_PROVIDER_SNAPSHOT_MISMATCH");
  return {
    odds: String(outcome.oddsDecimal),
    lineValue: outcome.line == null ? null : String(outcome.line),
    providerGeneratedAt: normalized.providerGeneratedAt,
    providerTimestampSource:"response.generated_at",
    verifiedAt: new Date(nowMs).toISOString()
  };
}

function createTicketProviderClient(redis, env) {
  let config;
  try {
    config = loadSportsbookConfig(env);
  } catch (error) {
    throw new AppError(503, "Konfigurasi koneksi atau kuota Sportradar tidak lengkap.", "SPORTSBOOK_PROVIDER_CONFIG_INVALID");
  }
  return new SportradarClient(config, {
    beforeRequest: async () => {
      await waitForSportradarRequestSlot(redis);
      await reserveSportradarCall(redis, config, Date.now(), { purpose: "bet" });
    },
    onRateLimit: ({ retryAfter }) => applySportradarRateLimitCooldown(redis, retryAfter)
  });
}

function createRegularV1TicketProviderClient(redis, env) {
  let config;
  try {
    config = loadRegularV1Config(env);
  } catch {
    throw new AppError(503, "Konfigurasi kuota dan akses Regular v1 Trial tidak valid.", "SPORTSBOOK_REGULAR_V1_CONFIG_INVALID");
  }
  if (!config.enabled) {
    throw new AppError(503, "Feed HT Regular v1 belum diaktifkan dengan baseline kuota terverifikasi.", "SPORTSBOOK_REGULAR_V1_DISABLED");
  }
  return new SportradarClient({
    apiKey:config.apiKey,
    regularBaseUrl:config.regularBaseUrl,
    maxCallsPer30Days:config.providerQuotaPer30Days,
    initialCallsUsed30Days:config.initialCallsUsed30Days,
    requestTimeoutMs:config.requestTimeoutMs
  },{
    beforeRequest:async()=>{
      await waitForRegularV1Request(redis);
      await reserveRegularV1Call(redis,config,Date.now(),{purpose:"bet"});
    },
    onRateLimit:({retryAfter})=>applyRegularV1RateLimitCooldown(redis,retryAfter)
  });
}

async function revalidateBetPriceWithProvider(providerClient, leg, storedRow, nowMs, env, redisClient) {
  if (leg.providerMarketKey.startsWith("regular-v1:")) {
    return withRegularV1TicketValidationCache(redisClient, leg, storedRow, async () => {
      let result;
      try {
        result = await providerClient.getRegularSportEventMarkets(leg.providerEventId);
      } catch (error) {
        const code = error?.code === "SPORTRADAR_RATE_LIMITED" ? "SPORTSBOOK_PROVIDER_RATE_LIMITED"
          : error?.code === "REGULAR_V1_BET_REVALIDATION_QUOTA_EXHAUSTED" ||
            error?.code === "REGULAR_V1_30_DAY_QUOTA_EXHAUSTED"
            ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED" : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
        throw new AppError(503, "Harga HT tidak dapat diverifikasi langsung oleh Regular v1. Taruhan ditolak.", code);
      }
      return verifyRegularV1BetPrice(result.body,leg,storedRow,Date.now());
    }, { requestTimeoutMs:providerClient?.config?.requestTimeoutMs ?? 15_000 });
  }
  let result;
  try {
    result = await providerClient.getSportEventMarkets(leg.providerEventId, { live: false });
  } catch (error) {
    const code = error?.code === "SPORTRADAR_RATE_LIMITED" ? "SPORTSBOOK_PROVIDER_RATE_LIMITED"
      : ["SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", "SPORTRADAR_BET_REVALIDATION_BUDGET_EXHAUSTED"].includes(error?.code) ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED"
        : error?.code === "SPORTRADAR_HOURLY_QUOTA_EXHAUSTED" ? "SPORTSBOOK_PROVIDER_QUOTA_EXHAUSTED"
          : "SPORTSBOOK_PROVIDER_UNAVAILABLE";
    throw new AppError(503, "Tidak dapat memverifikasi harga langsung ke Sportradar. Taruhan ditolak.", code);
  }
  return verifyProviderBetPrice(result.body, leg, storedRow, Date.now(), safeIntegerEnv(env, "SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS"));
}

export async function createSportsbookTicket(session, input, { redis, env = process.env, ip = "", providerClient = null } = {}) {
  const stake = input?.stake;
  assert(Array.isArray(input?.legs) && input.legs.length >= 1 && input.legs.length <= MAX_LEGS,
    400, "Jumlah pilihan taruhan tidak valid.", "SPORTSBOOK_LEGS_INVALID");
  const ticketLimits = getSportsbookTicketLimits(env, input.legs.length);
  validateStakeBounds(stake, ticketLimits.minStakeIdr, ticketLimits.maxStakeIdr, ticketLimits.label);
  const maxPayout = ticketLimits.maxPayoutIdr;
  const idempotencyKey = String(input?.idempotencyKey || "").trim();
  assert(/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey), 400,
    "Idempotency key wajib unik dan valid.", "SPORTSBOOK_IDEMPOTENCY_KEY_INVALID");
  const legs = input.legs.map(normalizeSportsbookLegInput);
  const eventIds = legs.map(leg => leg.providerEventId);
  assert(new Set(eventIds).size === eventIds.length, 400,
    "Satu tiket tidak boleh memuat dua pilihan dari pertandingan yang sama.", "SPORTSBOOK_DUPLICATE_EVENT");
  const fingerprint = requestFingerprint(stake, legs);
  const prior = await query(`
    SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
           balance_before,balance_after,metadata
    FROM sportsbook_v2_tickets
    WHERE member_id = $1 AND idempotency_key = $2
  `, [session.userId, idempotencyKey]);
  if (prior.rows[0]) return mapExistingTicket(prior.rows[0], fingerprint);

  // Idempotent replays return the already-committed ticket without requiring
  // live provider/feed readiness. This path is read-only and cannot debit again.
  const readiness = await getSportsbookBetAcceptanceReadiness({ redis, env });
  if (!readiness.enabled) {
    throw new AppError(503, "Penerimaan taruhan sportsbook belum siap atau sedang dihentikan demi keamanan.", "SPORTSBOOK_BET_ACCEPTANCE_NOT_READY", readiness);
  }

  // Read the exact stored selection, then verify it directly against Sportradar
  // before opening the financial transaction. Provider latency never holds DB locks.
  const dbClock = await query("SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms");
  const preflightNowMs = Number(dbClock.rows[0].now_ms);
  const preflight = [];
  for (const leg of legs) preflight.push(await loadBettablePrice(query, leg, preflightNowMs, env));
  let v2Client = providerClient && typeof providerClient.getSportEventMarkets === "function"
    ? providerClient : null;
  let regularV1Client = providerClient && typeof providerClient.getRegularSportEventMarkets === "function"
    ? providerClient : null;
  const providerChecks = [];
  for (let index = 0; index < legs.length; index += 1) {
    const leg = legs[index];
    const isRegularV1 = leg.providerMarketKey.startsWith("regular-v1:");
    if (isRegularV1 && !regularV1Client) regularV1Client = createRegularV1TicketProviderClient(redis,env);
    if (!isRegularV1 && !v2Client) v2Client = createTicketProviderClient(redis,env);
    providerChecks.push(await revalidateBetPriceWithProvider(
      isRegularV1 ? regularV1Client : v2Client,
      leg,preflight[index].row,Date.now(),env,redis
    ));
  }

  const ticketId = randomUUID();
  const invoice = `SB-${Date.now()}-${ticketId.slice(0, 8).toUpperCase()}`;

  return tx(async client => {
    const existing = await client.query(`
      SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
             balance_before,balance_after,metadata
      FROM sportsbook_v2_tickets
      WHERE member_id = $1 AND idempotency_key = $2
      FOR UPDATE
    `, [session.userId, idempotencyKey]);
    if (existing.rows[0]) return mapExistingTicket(existing.rows[0], fingerprint);

    const account = await memberAccount(client, session.userId, true);
    const dbTime = await client.query("SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms");
    const nowMs = Number(dbTime.rows[0].now_ms);
    const resolved = [];
    for (let index = 0; index < legs.length; index += 1) {
      const current = await loadBettablePrice(client, legs[index], nowMs, env);
      const before = preflight[index].row;
      assert(current.row.odds_decimal === before.odds_decimal &&
        new Date(current.row.scheduled_at).getTime() === new Date(before.scheduled_at).getTime() &&
        current.row.event_status === before.event_status &&
        current.row.start_time_confirmed === before.start_time_confirmed &&
        current.row.replaced_by === before.replaced_by &&
        current.row.market_active === before.market_active &&
        current.row.price_active === before.price_active &&
        current.row.is_live === before.is_live &&
        current.row.provider_market_key === before.provider_market_key &&
        current.row.provider_market_id === before.provider_market_id &&
        current.row.provider_book_id === before.provider_book_id &&
        current.row.provider_selection_key === before.provider_selection_key &&
        current.row.outcome_type === before.outcome_type &&
        current.row.line_value === before.line_value &&
        String(current.row.market_payload?.specifiers ?? "") === String(before.market_payload?.specifiers ?? "") &&
        current.outcomeCode === preflight[index].outcomeCode &&
        current.row.mapping_version === before.mapping_version,
      409, "Snapshot atau mapping berubah selama verifikasi provider. Kirim ulang tiket dengan odds terbaru.", "SPORTSBOOK_PROVIDER_SNAPSHOT_CHANGED");
      assert(decimalOddsToMicros(providerChecks[index].odds) === decimalOddsToMicros(current.odds), 409,
        "Harga provider tidak cocok dengan snapshot saat tiket diproses.", "SPORTSBOOK_PROVIDER_SNAPSHOT_MISMATCH");
      resolved.push(current);
    }

    const amounts = calculateSportsbookBetAmounts(stake, resolved.map(item => item.odds), maxPayout, ticketLimits.label);
    const metadata = {
      requestFingerprint: fingerprint,
      provider: [...new Set(resolved.map(item => item.providerProduct))].length === 1
        ? resolved[0].providerProduct : "mixed-sportradar-products",
      providerProducts: [...new Set(resolved.map(item => item.providerProduct))],
      priceVerifiedBy: "sportradar-synchronous-source-specific-sport-event-markets",
      providerVerifiedAt: providerChecks.map(check => check.verifiedAt),
      providerGeneratedAt: providerChecks.map(check => check.providerGeneratedAt),
      providerTimestampProvenance: providerChecks.map(check => check.providerTimestampSource ?? null),
      acceptedIp: String(ip || "").slice(0, 64),
      acceptedLegCount: resolved.length
    };
    const inserted = await client.query(`
      INSERT INTO sportsbook_v2_tickets(
        id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
        balance_before,balance_after,metadata
      ) VALUES($1,$2,$3,$4,$5,$6,'OPEN',$7,$8,$8,$9::jsonb)
      ON CONFLICT(member_id,idempotency_key) DO NOTHING
      RETURNING id
    `, [
      ticketId, invoice, session.userId, stake, amounts.totalOdds,
      amounts.potentialPayout, idempotencyKey, Number(account.current_balance), JSON.stringify(metadata)
    ]);
    if (!inserted.rowCount) {
      const duplicate = await client.query(`
        SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
               balance_before,balance_after,metadata
        FROM sportsbook_v2_tickets
        WHERE member_id = $1 AND idempotency_key = $2
        FOR UPDATE
      `, [session.userId, idempotencyKey]);
      assert(duplicate.rows[0], 409, "Idempotency collision; ulangi dengan key baru.", "SPORTSBOOK_IDEMPOTENCY_CONFLICT");
      return mapExistingTicket(duplicate.rows[0], fingerprint);
    }

    await enforceResponsiblePlay(session.userId, {
      kind: "BET", amount: stake, client, sessionCreatedAt: session.createdAt
    });

    for (let index = 0; index < resolved.length; index += 1) {
      const { row, outcomeCode } = resolved[index];
      await client.query(`
        INSERT INTO sportsbook_v2_ticket_legs(
          id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
          provider_market_name,provider_book_id,provider_book_name,provider_selection_key,
          provider_outcome_name,provider_outcome_type,provider_product,accepted_odds,source_updated_at,
          price_received_at,market_code,outcome_code,settlement_rule,mapping_version,line_value,period_code
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      `, [
        randomUUID(), ticketId, index + 1, row.provider_event_id, row.provider_market_key,
        row.provider_market_id, row.market_name, row.provider_book_id, row.provider_book_name,
        row.provider_selection_key, row.outcome_name, row.outcome_type,
        row.provider_product, row.odds_decimal, row.source_updated_at, row.received_at, row.market_code,
        outcomeCode, row.settlement_rule, row.mapping_version, row.line_value,
        row.period_code
      ]);
    }

    const ledger = await postTransfer(client, {
      memberId: session.userId,
      systemCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      memberDelta: -stake,
      type: "SPORTSBOOK_BET_PLACED",
      referenceType: "SPORTSBOOK_TICKET",
      referenceId: ticketId,
      idempotencyKey: `sportsbook:ticket:${ticketId}:placed`,
      metadata: { invoice, stake, totalOdds: amounts.totalOdds, potentialPayout: amounts.potentialPayout },
      actorId: session.userId
    });
    assert(ledger.duplicate !== true && ledger.transactionId, 500,
      "Ledger mendeteksi transaksi duplikat yang tidak diharapkan.", "SPORTSBOOK_LEDGER_IDEMPOTENCY_CONFLICT");

    // Stake is held from the member; the additional potential profit is reserved
    // from a separately funded risk account before the ticket can be accepted.
    const profitReserve = amounts.potentialPayout - stake;
    if (profitReserve > 0) {
      let reserve;
      try {
        reserve = await postSystemTransfer(client, {
          fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
          toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          amount: profitReserve,
          type: "SPORTSBOOK_PAYOUT_RESERVE",
          referenceType: "SPORTSBOOK_TICKET",
          referenceId: ticketId,
          idempotencyKey: `sportsbook:ticket:${ticketId}:reserve`,
          metadata: { invoice, stake, potentialPayout: amounts.potentialPayout, profitReserve },
          actorId: session.userId,
          requireFromAvailable: true
        });
      } catch (error) {
        if (error?.code === "SYSTEM_ACCOUNT_INSUFFICIENT") {
          throw new AppError(503, "Cadangan risiko sportsbook tidak mencukupi. Tiket tidak diterima dan saldo tidak dipotong.", "SPORTSBOOK_RISK_RESERVE_INSUFFICIENT");
        }
        throw error;
      }
      assert(reserve.duplicate !== true && reserve.transactionId, 500,
        "Dana risk reserve tidak berhasil dikunci.", "SPORTSBOOK_RISK_RESERVE_FAILED");
    }

    const ticketUpdate = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET ledger_transaction_id=$1,balance_before=$2,balance_after=$3
      WHERE id=$4 AND status='OPEN'
      RETURNING id
    `, [ledger.transactionId, ledger.before, ledger.after, ticketId]);
    assert(ticketUpdate.rowCount === 1, 500,
      "Status tiket berubah saat transaksi diterima.", "SPORTSBOOK_TICKET_STATE_CONFLICT");
    await audit({
      actorId: session.userId, actorRole: "MEMBER", action: "SPORTSBOOK_BET_ACCEPTED",
      targetType: "SPORTSBOOK_TICKET", targetId: ticketId,
      details: { invoice, stake, totalOdds: amounts.totalOdds, potentialPayout: amounts.potentialPayout, legs: resolved.length },
      ip, client
    });

    return {
      id: ticketId, invoice, stake, totalOdds: amounts.totalOdds,
      potentialPayout: amounts.potentialPayout, status: "OPEN",
      ledgerTransactionId: ledger.transactionId,
      balanceBefore: ledger.before, balanceAfter: ledger.after, duplicate: false
    };
  });
}

export const __sportsbookBetting = {
  FEED_STATUS_KEY, SNAPSHOT_KEY,
  SOCCER_STATUS_KEY, SOCCER_HEARTBEAT_KEY,
  SETTLEMENT_STATUS_KEY, SETTLEMENT_HEARTBEAT_KEY,
  ODDS_SCALE, MAX_LEGS, PROVIDER_PRODUCT, KICKOFF_CUTOFF_MINUTES, validateStakeBounds, getSportsbookBetAcceptanceReadiness, getSportsbookTicketLimits
};


export async function listMemberSportsbookTickets(memberId, { limit = 20, offset = 0 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
  const safeOffset = Number.isInteger(offset) ? Math.max(0, offset) : 0;
  const result = await query(`
    SELECT t.id,t.invoice,t.stake,t.total_odds::text AS total_odds,
           t.potential_payout,t.status,t.accepted_at,t.settled_at,
           t.review_required,t.review_reason,
           COALESCE(jsonb_agg(jsonb_build_object(
             'eventId',l.provider_event_id,
             'home',e.home_name,
             'away',e.away_name,
             'scheduledAt',e.scheduled_at,
             'market',l.provider_market_name,
             'bookmaker',l.provider_book_name,
             'selection',l.provider_outcome_name,
             'outcomeType',l.provider_outcome_type,
             'lineValue',l.line_value,
             'periodCode',l.period_code,
             'acceptedOdds',l.accepted_odds::text,
             'resultStatus',l.result_status
           ) ORDER BY l.leg_no) FILTER (WHERE l.id IS NOT NULL),'[]'::jsonb) AS legs
    FROM sportsbook_v2_tickets t
    LEFT JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    LEFT JOIN sportsbook_v2_events e ON e.provider_event_id=l.provider_event_id
    WHERE t.member_id=$1
    GROUP BY t.id
    ORDER BY t.accepted_at DESC
    LIMIT $2 OFFSET $3
  `, [memberId, safeLimit, safeOffset]);
  return { tickets: result.rows, limit: safeLimit, offset: safeOffset };
}
