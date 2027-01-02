import { createHash, randomUUID } from "node:crypto";
import { config as appConfig } from "../config.js";
import { isSettlementWorkerRequired } from "../non-money-mode.js";
import { query, tx } from "../db.js";
import { quotaLedgerPool } from "./db.js";
import { AppError, assert } from "../errors.js";
import {
  ensureSystemAccounts, memberAccount, postTransfer, postSystemTransfer, SYSTEM_ACCOUNTS
} from "../ledger.js";
import { enforceResponsiblePlay } from "../responsible-play.js";
import { audit } from "../audit.js";
import {
  priceMarket, balanceMarketLiability, decimalOddsToMicros, evaluateOddsMovement,
  assertMarketAcceptingBets, assertFreshInternalFixture, createAutoBetstop,
  readSportsbookRiskGuardLimits, assertSportsbookRiskExposure, assertSportsbookEventLiability
} from "./internal-odds-engine.js";
import {
  getSportsbookBetLimits, getSportsbookTicketLimits, calculateSportsbookBetAmounts,
  calculateRequiredSportsbookRiskReserve, assertNoPendingSportsbookEventReview
} from "./betting-service.js";
import { loadSoccerV4Config } from "./soccer-v4-config.js";
import { createAuthoritativeQuotaLedger } from "./authoritative-quota-ledger.js";
import { SPORTRADAR_QUOTA_ACCOUNT_KEYS } from "./quota-ledger-client.js";
import { redis as apiRedis } from "../redis.js";
import { publishSportsbookEvent } from "./odds-publisher.js";
import { logger } from "../logger.js";
import { filterCompleteBettableEvents, filterPublicFt1x2Events, hasCompleteBettableMarketSet } from "./market-coverage.js";
import { AH_INDEPENDENCE_METHOD, INTERNAL_CALIBRATION_MODEL_VERSION, evaluateMarketPublicationGate } from "./market-publication-gate.js";
import { evaluateSportsbookRealMoneyLegalGate } from "./legal-gate.js";
import { parseLineToMicros, isValidMarketLine, formatMicrosToLine } from "./pricing-line-codec.js";

const SOCCER_STATUS = "sportsbook:soccer-v4:status:v1";
const SOCCER_HEARTBEAT = "sportsbook:soccer-v4:worker-heartbeat:v1";
const FIXTURE_STATUS = "sportsbook:soccer-v4:fixture-status:v1";
const FIXTURE_HEARTBEAT = "sportsbook:soccer-v4:fixture-heartbeat:v1";
const SETTLEMENT_STATUS = "sportsbook:settlement:status:v1";
const SETTLEMENT_HEARTBEAT = "sportsbook:settlement:heartbeat:v1";
const MODEL_STATUS = "sportsbook:internal-model:status:v1";
const MODEL_HEARTBEAT = "sportsbook:internal-model:heartbeat:v1";
const soccerQuotaLedger = createAuthoritativeQuotaLedger({ pool: quotaLedgerPool });
const PUBLIC_SPORTSBOOK_COMPETITION_ID = "sr:competition:17";
const SCALE = 1_000_000n;
const MAX_LEGS = 10;
const MARKET = Object.freeze({
  SOCCER_1X2_3WAY: { id: "SOCCER_1X2_3WAY", name: "1x2", selections: ["HOME","DRAW","AWAY"], line: false },
  SOCCER_ASIAN_HANDICAP_2WAY: { id: "SOCCER_ASIAN_HANDICAP_2WAY", name: "handicap", selections: ["HOME_HANDICAP","AWAY_HANDICAP"], line: true },
  SOCCER_TOTALS_2WAY: { id: "SOCCER_TOTALS_2WAY", name: "total", selections: ["OVER","UNDER"], line: true }
});
export function validateMarketPublication(market,evidence,{publicationEnabled=process.env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED==="true",now=Date.now()}={}) {
  const marketCode=String(market?.marketCode||market?.market_code||"").toUpperCase();
  const oddsOrigin=String(market?.oddsOrigin||market?.odds_origin||"OWNER").toUpperCase();
  const expectedMarket={
    providerEventId:market?.providerEventId||market?.provider_event_id,
    marketCode,
    periodCode:market?.periodCode||market?.period_code,
    lineValue:(market?.lineValue??market?.line_value)==null?null:Number(market.lineValue??market.line_value)
  };
  if(marketCode==="SOCCER_1X2_3WAY"&&oddsOrigin==="OWNER")
    return {allowed:true,reason:"OWNER_1X2_EXPLICIT_EXCEPTION"};
  if(marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&oddsOrigin!=="MODEL")
    return {allowed:false,reason:"AH_INTERNAL_VALIDATION_REQUIRED"};
  if(oddsOrigin!=="MODEL"&&marketCode!=="SOCCER_TOTALS_2WAY")
    return {allowed:true,reason:"SKILL_EVIDENCE_NOT_REQUIRED_FOR_MARKET"};
  return evaluateMarketPublicationGate({
    publicationEnabled,
    internalCalibrationEvidence:evidence,
    expectedMarket,
    now
  });
}
export function isCurrentInternalMarketForMovementGuard(existingMarket, now = Date.now()) {
  const expiry = Date.parse(existingMarket?.odds_expires_at);
  return existingMarket?.status === "ACTIVE" && Number.isFinite(expiry) && expiry > now + 60_000;
}
const LABEL = Object.freeze({
  HOME: "Home", DRAW: "Draw", AWAY: "Away",
  HOME_HANDICAP: "Home", AWAY_HANDICAP: "Away", OVER: "Over", UNDER: "Under"
});
const asJson = value => value && typeof value === "object" ? value : {};
const parseJson = raw => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
const safeInt = value => Number.isSafeInteger(Number(value)) ? Number(value) : null;

function fail(status, message, code, details) { throw new AppError(status, message, code, details); }
function getInternalFixtureMaxAgeSeconds(){
  // Keep the fixture freshness boundary fixed at 15 minutes across API and workers.
  return 900;
}
function assertFreshFixtureForPricing(event){
  const maxAgeSeconds=getInternalFixtureMaxAgeSeconds();
  try{
    return assertFreshInternalFixture({
      snapshotAt:event?.snapshot_at,
      providerGeneratedAt:event?.provider_generated_at,
      maxAgeSeconds,
      now:Date.now()
    });
  }catch(error){
    fail(409,"Data pertandingan dari provider sudah kedaluwarsa atau tidak lengkap.",
      error?.code||"INTERNAL_FIXTURE_STALE");
  }
}

function getInternalOddsMovementLimitBps(){
  const raw=String(process.env.SPORTSBOOK_INTERNAL_MAX_ODDS_MOVE_BPS??"2000").trim();
  const value=/^[0-9]+$/.test(raw)?Number(raw):NaN;
  assert(Number.isSafeInteger(value)&&value>=100&&value<=5000,503,
    "Batas perubahan odds internal tidak valid.","INTERNAL_ODDS_MOVEMENT_CONFIG_INVALID");
  return value;
}

export function validateLine(marketCode, value) {
  if (!MARKET[marketCode]?.line) {
    assert(value === null || value === undefined || value === "", 400,
      "Market 1X2 tidak memakai line.", "INTERNAL_LINE_NOT_ALLOWED");
    return null;
  }
  let lineMicros = null;
  try {
    lineMicros = parseLineToMicros(value);
  } catch {
    lineMicros = null;
  }
  assert(lineMicros !== null && isValidMarketLine(marketCode, lineMicros), 400,
    "Line Asian Handicap/Total harus kelipatan 0,25 dan berada dalam batas aman.", "INTERNAL_LINE_INVALID");
  return formatMicrosToLine(lineMicros);
}
function marketSelectionLine(marketCode, marketLine, selectionCode) {
  if (marketCode === "SOCCER_ASIAN_HANDICAP_2WAY" && selectionCode === "AWAY_HANDICAP") {
    return (-Number(marketLine)).toFixed(4);
  }
  return marketLine;
}
function parseMarketRows(rows, now) {
  const events = new Map();
  for (const row of rows) {
    let event = events.get(row.provider_event_id);
    if (!event) {
      event = {
        id: row.provider_event_id,
        sportId: row.sport_id,
        competition: row.competition_name || "Kompetisi belum tersedia",
        competitionId: row.competition_id,
        scheduled: row.scheduled_at,
        status: row.event_status,
        isInPlay: row.is_in_play === true,
        home: row.home_name,
        away: row.away_name,
        startTimeConfirmed: row.start_time_confirmed === true,
        replacedBy: row.replaced_by || null,
        betstopActive: row.betstop_active === true,
        snapshotAt: row.snapshot_at || null,
        providerGeneratedAt: row.provider_generated_at || null,
        fixtureFresh: (() => {
          const snapshotAt = Date.parse(String(row.snapshot_at || ""));
          const providerGeneratedAt = Date.parse(String(row.provider_generated_at || ""));
          return Number.isFinite(snapshotAt) && Number.isFinite(providerGeneratedAt) &&
            snapshotAt > now - 900_000 && snapshotAt <= now + 60_000 &&
            providerGeneratedAt > now - 900_000 && providerGeneratedAt <= now + 60_000;
        })(),
        markets: []
      };
      events.set(row.provider_event_id, event);
    }
    let market = event.markets.find(item => item.internalMarketId === row.market_id);
    if (!market) {
      const definition = MARKET[row.market_code];
      if (!definition) continue;
      const active = row.market_status === "ACTIVE" && row.odds_expires_at &&
        Date.parse(row.odds_expires_at) > now && !event.betstopActive;
      market = {
        id: row.market_code,
        marketCode: row.market_code,
        key: "internal:" + row.market_id,
        name: row.market_name || definition.name,
        providerProduct: "gasterus-internal",
        periodCode: row.period_code,
        live: row.market_is_live === true,
        isInPlay: row.market_is_live === true,
        isActive: row.market_status === "ACTIVE",
        internalMarketId: row.market_id,
        lineValue: row.market_line_value == null ? null : String(row.market_line_value),
        oddsExpiresAt: row.odds_expires_at,
        books: [{ id: "GASTERUS", name: "GASTERUS", outcomes: [] }],
        _active: active
      };
      event.markets.push(market);
    }
    if (!row.selection_id) continue;
    const selectionActive = row.selection_status === "ACTIVE" && market._active;
    const outcomeType = ({
      HOME:"home", DRAW:"draw", AWAY:"away",
      HOME_HANDICAP:"home_handicap", AWAY_HANDICAP:"away_handicap",
      OVER:"over", UNDER:"under"
    })[row.selection_code];
    if (!outcomeType) continue;
    market.books[0].outcomes.push({
      selectionKey: "internal:" + row.selection_id,
      type: outcomeType,
      name: LABEL[row.selection_code],
      line: row.selection_line_value == null ? null : Number(row.selection_line_value),
      oddsDecimal: Number(row.odds_decimal),
      bettable: selectionActive,
      internalMarketId: row.market_id,
      internalSelectionId: row.selection_id,
      version: Number(row.selection_version),
      updatedAt: row.selection_updated_at
    });
  }
  return [...events.values()].map(event => {
    const markets = event.markets.map(market => {
      const { _active, ...visible } = market;
      return visible;
    });
    const oddsAvailable = markets.some(market =>
      market.isActive === true &&
      Date.parse(String(market.oddsExpiresAt || "")) > now &&
      (market.books || []).some(book => (book.outcomes || []).some(outcome =>
        outcome.bettable === true &&
        Number.isFinite(Number(outcome.oddsDecimal)) && Number(outcome.oddsDecimal) > 1
      ))
    );
    return {
      ...event,
      markets,
      oddsAvailable,
      oddsStatus: oddsAvailable ? "AVAILABLE" : "UNAVAILABLE",
      fixtureDataStatus: event.fixtureFresh ? "FRESH" : "STALE"
    };
  });
}

export async function readInternalSportsbookSnapshot({ now = Date.now(), publicOnly = false } = {}) {
  const fixtureMaxAgeSeconds=getInternalFixtureMaxAgeSeconds();
  const marketPublicationEnabled=process.env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED === "true";
  const { rows } = await query(`
    SELECT e.provider_event_id,e.sport_id,e.competition_id,e.competition_name,
           e.scheduled_at,e.event_status,e.home_name,e.away_name,e.provider_payload,
           e.snapshot_at,e.provider_generated_at,
           COALESCE((e.provider_payload->>'isInPlay')::boolean,FALSE) AS is_in_play,
           COALESCE((e.provider_payload->'sport_event'->>'start_time_confirmed')::boolean,(e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed,
           COALESCE(NULLIF(e.provider_payload->>'replacedBy',''),NULLIF(e.provider_payload->'sport_event'->>'replaced_by','')) AS replaced_by,
           EXISTS(SELECT 1 FROM sportsbook_internal_betstops b
                  WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,
           evidence.pricing_evidence,
           m.id AS market_id,m.market_code,m.period_code,m.line_value AS market_line_value,
           m.status AS market_status,m.odds_expires_at,m.odds_origin AS market_odds_origin,
           COALESCE((e.provider_payload->>'isInPlay')::boolean,FALSE) AS market_is_live,
           CASE m.market_code WHEN 'SOCCER_1X2_3WAY' THEN '1x2'
             WHEN 'SOCCER_ASIAN_HANDICAP_2WAY' THEN 'handicap' ELSE 'total' END AS market_name,
           s.id AS selection_id,s.selection_code,s.line_value AS selection_line_value,
           s.odds_decimal::text AS odds_decimal,s.status AS selection_status,
           s.version AS selection_version,s.updated_at AS selection_updated_at
    FROM sportsbook_v2_events e
    LEFT JOIN sportsbook_internal_markets m
      ON m.provider_event_id=e.provider_event_id
     AND m.status <> 'CLOSED'
     AND NOT (m.period_code='HT' AND m.market_code IN ('SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY'))
     AND e.snapshot_at IS NOT NULL
     AND e.snapshot_at > now()-($1::int * interval '1 second')
     AND e.snapshot_at <= now()+interval '60 seconds'
     AND e.provider_generated_at IS NOT NULL
     AND e.provider_generated_at > now()-($1::int * interval '1 second')
     AND e.provider_generated_at <= now()+interval '60 seconds'
    LEFT JOIN sportsbook_internal_selections s ON s.market_id=m.id
    LEFT JOIN LATERAL (
      SELECT a.after_state->'pricingEvidence' AS pricing_evidence
      FROM sportsbook_internal_odds_audit a
      WHERE a.market_id=m.id AND a.action='MODEL_PRICED'
        AND a.after_state->'pricingEvidence' IS NOT NULL
      ORDER BY a.created_at DESC,a.id DESC
      LIMIT 1
    ) evidence ON TRUE
    WHERE e.sport_id='sr:sport:1'
      AND e.competition_id=$2
      AND e.scheduled_at > now()+interval '5 minutes'
      AND lower(e.event_status) IN ('not_started','scheduled')
    ORDER BY e.scheduled_at,e.competition_name,e.home_name,m.period_code,m.market_code,m.line_value,
             s.selection_code
  `,[fixtureMaxAgeSeconds,PUBLIC_SPORTSBOOK_COMPETITION_ID]);
  const visibleRows = publicOnly
    ? rows.filter(row => {
        // Fixture rows are retained independently of market publication.
        // Odds rows remain hidden unless fixture freshness and active market
        // validity are both proven by the query and expiry checks.
        if(!row.market_id)return true;
        if(!marketPublicationEnabled || row.market_status!=="ACTIVE" ||
           !row.odds_expires_at || Date.parse(row.odds_expires_at)<=now)return false;
        return validateMarketPublication({
          providerEventId:row.provider_event_id,marketCode:row.market_code,
          periodCode:row.period_code,lineValue:row.market_line_value,
          oddsOrigin:row.market_odds_origin
        },row.pricing_evidence,{publicationEnabled:true,now}).allowed;
      })
    : rows;
  const fixtureSeedRows = publicOnly
    ? [...new Map(rows.map(row => [row.provider_event_id, {
        ...row,
        market_id:null,market_code:null,period_code:null,market_line_value:null,
        market_status:null,odds_expires_at:null,market_odds_origin:null,
        market_name:null,selection_id:null,selection_code:null,
        selection_line_value:null,odds_decimal:null,selection_status:null,
        selection_version:null,selection_updated_at:null
      }])).values()]
    : [];
  const parsedEvents = parseMarketRows(publicOnly
    ? [...fixtureSeedRows,...visibleRows]
    : visibleRows, now);
  const coverage = publicOnly
    ? filterPublicFt1x2Events(parsedEvents,{now})
    : filterCompleteBettableEvents(parsedEvents,{now});
  const events = coverage.events;
  return {
    version: 1,
    source: "gasterus-internal-odds",
    fetchedAt: new Date(now).toISOString(),
    complete: true,
    quotaLimited: false,
    marketFeeds: [],
    events,
    counts: {
      events: events.length,
      markets: events.reduce((sum,event)=>sum+event.markets.length,0),
      selections: events.reduce((sum,event)=>sum+event.markets.reduce((n,m)=>n+(m.books[0]?.outcomes.length||0),0),0),
      eligibleEvents: coverage.eligibleEvents,
      completeEvents: coverage.completeEvents,
      displayEvents: coverage.displayEvents,
      incompleteEvents: coverage.incompleteEvents
    }
  };
}

export async function listInternalSportsbookFixtures({ limit = 100 } = {}) {
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, 400,
    "Batas fixture tidak valid.", "INTERNAL_FIXTURE_LIMIT_INVALID");
  const fixtureMaxAgeSeconds=getInternalFixtureMaxAgeSeconds();
  const { rows } = await query(`
    SELECT e.provider_event_id,e.competition_name,e.scheduled_at,e.event_status,
           e.home_name,e.away_name,e.snapshot_at,e.provider_generated_at,
           COALESCE((e.provider_payload->'sport_event'->>'start_time_confirmed')::boolean,(e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed,
           COALESCE(NULLIF(e.provider_payload->>'replacedBy',''),NULLIF(e.provider_payload->'sport_event'->>'replaced_by','')) AS replaced_by,
           COUNT(m.id)::int AS internal_market_count,
           EXISTS(SELECT 1 FROM sportsbook_internal_betstops b
                  WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active
    FROM sportsbook_v2_events e
    LEFT JOIN sportsbook_internal_markets m
      ON m.provider_event_id=e.provider_event_id AND m.status <> 'CLOSED'
     AND NOT (m.period_code='HT' AND m.market_code IN ('SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY'))
    WHERE e.sport_id='sr:sport:1'
      AND e.scheduled_at > now()+interval '5 minutes'
      AND lower(e.event_status) IN ('not_started','scheduled')
    GROUP BY e.provider_event_id,e.competition_name,e.scheduled_at,e.event_status,
             e.home_name,e.away_name,e.provider_payload
    ORDER BY e.scheduled_at ASC
    LIMIT $1
  `,[limit,fixtureMaxAgeSeconds]);
  return rows.map(row=>({
    providerEventId:row.provider_event_id,
    competition:row.competition_name,
    scheduledAt:row.scheduled_at,
    status:row.event_status,
    home:row.home_name,away:row.away_name,
    startTimeConfirmed:row.start_time_confirmed===true,
    replacedBy:row.replaced_by||null,
    snapshotAt:row.snapshot_at||null,
    providerGeneratedAt:row.provider_generated_at||null,
    fixtureFresh: (() => {
      const snapshotAt=Date.parse(String(row.snapshot_at||""));
      const providerGeneratedAt=Date.parse(String(row.provider_generated_at||""));
      return Number.isFinite(snapshotAt)&&Number.isFinite(providerGeneratedAt)&&
        snapshotAt>Date.now()-900_000&&snapshotAt<=Date.now()+60_000&&
        providerGeneratedAt>Date.now()-900_000&&providerGeneratedAt<=Date.now()+60_000;
    })(),
    internalMarketCount:Number(row.internal_market_count),
    betstopActive:row.betstop_active===true
  }));
}

function heartbeatHealthy(value, now, maxAgeMs) {
  const at = Date.parse(String(value || ""));
  return Number.isFinite(at) && at <= now + 60_000 && now - at <= maxAgeMs;
}

export function normalizeRiskReserveBalance(value) {
  let exact;
  if (typeof value === "bigint") exact = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) exact = BigInt(value);
  else if (typeof value === "string" && /^-?\d+$/.test(value)) exact = BigInt(value);
  else return null;
  if (exact < BigInt(Number.MIN_SAFE_INTEGER) || exact > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(exact);
}

export async function getInternalSportsbookReadiness({
  redis, env = process.env, now = Date.now(),
  loadSoccerQuotaUsage = async config => {
    const usage = await soccerQuotaLedger.getUsage({
      accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider
    });
    if (usage.bootstrapped !== true || usage.quotaLimit !== config.maxCallsPer30Days) {
      throw new Error("SOCCER_V4_AUTHORITATIVE_QUOTA_LEDGER_UNAVAILABLE");
    }
    return {
      used: usage.usedCalls,
      limit: usage.quotaLimit,
      remaining: usage.remaining,
      routineRemaining: usage.routineRemaining
    };
  },
  loadRiskReserveBalance = async () => {
    const result = await query("SELECT current_balance::text AS balance FROM ledger_accounts WHERE account_code=$1",
      [SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE]);
    return result.rows[0] ? result.rows[0].balance : null;
  }
} = {}) {
  const reasons = [];
  const settlementWorkerRequired = isSettlementWorkerRequired(appConfig.nonMoneyMode);
  if (appConfig.nonMoneyMode) reasons.push("NON_MONEY_MODE");
  const legalGate = evaluateSportsbookRealMoneyLegalGate(env);
  if (!legalGate.allowed) reasons.push(legalGate.reason);
  const limits = getSportsbookBetLimits(env);
  const riskGuardLimits = readSportsbookRiskGuardLimits(env);
  if (!riskGuardLimits.configured) reasons.push("SPORTSBOOK_RISK_LIMITS_NOT_CONFIGURED");
  if (String(env.SPORTSBOOK_BET_ACCEPTANCE_ENABLED || "").toLowerCase() !== "true") reasons.push("BET_ACCEPTANCE_DISABLED");
  if (settlementWorkerRequired && String(env.SPORTSBOOK_SETTLEMENT_ENABLED || "").toLowerCase() !== "true") reasons.push("SETTLEMENT_ENGINE_DISABLED");
  if (env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED !== "true") reasons.push("MARKET_PUBLICATION_DISABLED");
  let soccerConfig = null, soccerQuota = null;
  try {
    soccerConfig = loadSoccerV4Config(env);
    if (!soccerConfig.enabled) reasons.push("SOCCER_RESULTS_WORKER_DISABLED");
  } catch {
    reasons.push("SOCCER_RESULTS_CONFIGURATION_INVALID");
  }
  if (soccerConfig?.enabled) {
    try {
      // PostgreSQL is authoritative. Redis is a disposable 5-minute cache and
      // must never determine readiness after its TTL expires between hourly polls.
      soccerQuota = await loadSoccerQuotaUsage(soccerConfig);
    } catch {
      reasons.push("SOCCER_RESULTS_QUOTA_UNAVAILABLE");
    }
  }
  if (!limits.single.configured) reasons.push("SINGLE_BET_LIMITS_NOT_CONFIGURED");
  if (!limits.parlay.configured) reasons.push("PARLAY_BET_LIMITS_NOT_CONFIGURED");

  let riskReserveBalance = null;
  const requiredReserve = calculateRequiredSportsbookRiskReserve(limits);
  try {
    riskReserveBalance = normalizeRiskReserveBalance(await loadRiskReserveBalance());
    if (riskReserveBalance === null || !Number.isSafeInteger(requiredReserve) ||
        riskReserveBalance < requiredReserve) reasons.push("RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT");
  } catch { reasons.push("RISK_RESERVE_ACCOUNT_UNAVAILABLE"); }

  let soccerStatus = null, fixtureStatus = null, settlementStatus = null, modelStatus = null;
  let soccerHeartbeat = null, fixtureHeartbeat = null, settlementHeartbeat = null, modelHeartbeat = null;
  try {
    const [ss,sh,fs,fh,ts,th,ms,mh] = await Promise.all([
      redis?.get(SOCCER_STATUS),redis?.get(SOCCER_HEARTBEAT),
      redis?.get(FIXTURE_STATUS),redis?.get(FIXTURE_HEARTBEAT),
      redis?.get(SETTLEMENT_STATUS),redis?.get(SETTLEMENT_HEARTBEAT),
      redis?.get(MODEL_STATUS),redis?.get(MODEL_HEARTBEAT)
    ]);
    soccerStatus=parseJson(ss); fixtureStatus=parseJson(fs); settlementStatus=parseJson(ts);
    soccerHeartbeat=sh; fixtureHeartbeat=fh; settlementHeartbeat=th;
    modelStatus=parseJson(ms); modelHeartbeat=mh;
  } catch { reasons.push("SPORTSBOOK_WORKER_STATE_UNAVAILABLE"); }
  const maxSoccerAge = 3 * 60 * 60 * 1000;
  if (!heartbeatHealthy(soccerHeartbeat,now,maxSoccerAge) ||
      (soccerStatus?.cycleComplete !== true && soccerStatus?.pagination?.complete !== true)) {
    reasons.push("SOCCER_RESULTS_WORKER_UNHEALTHY");
  }
  if (!heartbeatHealthy(fixtureHeartbeat,now,26*60*60*1000) || fixtureStatus?.healthy !== true ||
      fixtureStatus?.complete !== true) reasons.push("SOCCER_FIXTURE_FEED_UNHEALTHY");
  const settlementPollSeconds = Number(env.SPORTSBOOK_SETTLEMENT_POLL_SECONDS || 15);
  if (settlementWorkerRequired && (settlementStatus?.healthy !== true ||
      !heartbeatHealthy(settlementHeartbeat,now,Math.max(10*settlementPollSeconds*1000,5*60_000)))) {
    reasons.push("SETTLEMENT_WORKER_UNHEALTHY");
  }
  if (modelStatus?.healthy !== true ||
      !heartbeatHealthy(modelHeartbeat,now,15*60_000)) {
    reasons.push("INTERNAL_ODDS_MODEL_UNHEALTHY");
  }
  const summary = settlementStatus?.summary;
  if (settlementWorkerRequired && (!summary || !Number.isSafeInteger(summary.liquidityBlocked) || summary.liquidityBlocked > 0)) {
    reasons.push("SPORTSBOOK_SETTLEMENT_LIQUIDITY_BLOCKED");
  }
  let pendingReviews = null;
  try {
    const r=await query("SELECT COUNT(*)::int AS count FROM sportsbook_v2_tickets WHERE review_required=TRUE");
    pendingReviews=Number(r.rows[0]?.count||0);
  } catch { reasons.push("SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE"); }

  const result = {
    enabled: reasons.length===0,
    reasons:[...new Set(reasons)],
    legalGate: { jurisdiction: legalGate.jurisdiction, approved: legalGate.allowed, reason: legalGate.reason },
    bettingLimits:{
      single:{minStakeIdr:limits.single.minStakeIdr,maxStakeIdr:limits.single.maxStakeIdr,maxPayoutIdr:limits.single.maxPayoutIdr},
      parlay:{minStakeIdr:limits.parlay.minStakeIdr,maxStakeIdr:limits.parlay.maxStakeIdr,maxPayoutIdr:limits.parlay.maxPayoutIdr}
    },
    riskReserveBalance,requiredRiskReserveBalance:requiredReserve,
    riskGuardLimitsConfigured:riskGuardLimits.configured,
    soccerQuota, pendingResultCorrectionReviews:pendingReviews,
    fixtureFeed: fixtureStatus ? {
      completedAt:fixtureStatus.completedAt||null,
      events:Number(fixtureStatus.events||0),
      incidents:Number(fixtureStatus.incidents||0)
    }:null,
    soccerHeartbeatAt: soccerHeartbeat || null,
    fixtureHeartbeatAt: fixtureHeartbeat || null,
    settlementHeartbeatAt:settlementHeartbeat||null,
    kickoffCutoffMinutes:5
  };
  return result;
}

export function combineInternalSportsbookReadiness(readiness, snapshot, {now=Date.now()} = {}) {
  const events=snapshot?.events||[];
  const eligibleEvents=Number(snapshot?.counts?.eligibleEvents??events.length);
  const completeEvents=Number(snapshot?.counts?.completeEvents??
    events.filter(event=>hasCompleteBettableMarketSet(event,now)).length);
  const incompleteEvents=Number(snapshot?.counts?.incompleteEvents??
    Math.max(0,eligibleEvents-completeEvents));
  const validCoverageCounts=Number.isSafeInteger(eligibleEvents)&&eligibleEvents>=0&&
    Number.isSafeInteger(completeEvents)&&completeEvents>=0&&completeEvents<=eligibleEvents&&
    Number.isSafeInteger(incompleteEvents)&&incompleteEvents>=0&&
    eligibleEvents===completeEvents+incompleteEvents;
  const hasCompleteMarketCoverage=validCoverageCounts&&eligibleEvents>0&&completeEvents>=1;
  const reasons=[...(readiness?.reasons||[])];
  if(!hasCompleteMarketCoverage)reasons.push("NO_ACTIVE_INTERNAL_ODDS");
  return {
    ...readiness,
    enabled:readiness?.enabled===true && hasCompleteMarketCoverage,
    reasons:[...new Set(reasons)],
    hasFreshBettableSelection:hasCompleteMarketCoverage,
    marketCoverage:{eligibleEvents,completeEvents,incompleteEvents}
  };
}

export function normalizePricingEvidence(value,actorType){
 if(value==null)return null;
 assert(actorType==="RISK_ENGINE"&&value&&typeof value==="object"&&!Array.isArray(value),400,
  "Bukti kalibrasi hanya dapat ditulis oleh risk engine.","INTERNAL_PRICING_EVIDENCE_INVALID");
 const source=String(value.source||""),providerEventId=String(value.providerEventId||"");
 const competitionId=String(value.competitionId||""),marketCode=String(value.marketCode||"").toUpperCase();
 const periodCode=String(value.periodCode||"").toUpperCase(),rawLine=value.lineValue;
 assert(source==="GASTERUS_INTERNAL_CALIBRATION",400,
  "Sumber bukti pricing harus berasal dari kalibrasi internal GASTERUS.","INTERNAL_PRICING_EVIDENCE_SOURCE_INVALID");
 let micros=null,validLine=rawLine===null;
 if(rawLine!==null){try{micros=parseLineToMicros(rawLine);validLine=micros!==null&&isValidMarketLine(marketCode,micros);}catch{validLine=false;}}
 const lineValue=rawLine===null?null:validLine?Number(formatMicrosToLine(micros)):NaN;
 const allowedIdentity=["SOCCER_1X2_3WAY","SOCCER_TOTALS_2WAY","SOCCER_ASIAN_HANDICAP_2WAY"].includes(marketCode);
 assert(/^sr:sport_event:\d+$/.test(providerEventId)&&competitionId==="sr:competition:17"&&
  allowedIdentity&&periodCode==="FT"&&validLine&&
  (marketCode!=="SOCCER_1X2_3WAY"||lineValue===null)&&
  (marketCode!=="SOCCER_TOTALS_2WAY"||lineValue===2.5)&&
  (marketCode!=="SOCCER_ASIAN_HANDICAP_2WAY"||
   (Number.isFinite(lineValue)&&Math.abs(lineValue)<=4&&Math.abs(lineValue*4-Math.round(lineValue*4))<1e-8)),400,
  "Identitas bukti kalibrasi internal tidak valid.","INTERNAL_PRICING_EVIDENCE_IDENTITY_INVALID");
 const sampleSize=Number(value.sampleSize),brierSkillScore=Number(value.brierSkillScore);
 const logLossSkillScore=Number(value.logLossSkillScore),ece=Number(value.ece);
 const brierSkillLower=Number(value.brierSkillLower),logLossSkillLower=Number(value.logLossSkillLower);
 const confidenceLevel=Number(value.confidenceLevel),bootstrapReplicates=Number(value.bootstrapReplicates);
 assert(Number.isSafeInteger(sampleSize)&&sampleSize>=200&&
  Number.isFinite(brierSkillScore)&&brierSkillScore>0&&
  Number.isFinite(logLossSkillScore)&&logLossSkillScore>0&&
  Number.isFinite(brierSkillLower)&&brierSkillLower>0&&
  Number.isFinite(logLossSkillLower)&&logLossSkillLower>0&&
  confidenceLevel===0.95&&bootstrapReplicates===2000&&
  Number.isFinite(ece)&&ece>=0&&ece<=0.08,409,
  "Bukti kalibrasi internal belum memenuhi batas sampel dan kualitas.","INTERNAL_MODEL_CALIBRATION_NOT_MET");
 const independenceMethod=value.independenceMethod==null?null:String(value.independenceMethod);
 assert(marketCode!=="SOCCER_ASIAN_HANDICAP_2WAY"||(
  independenceMethod===AH_INDEPENDENCE_METHOD&&value.provenanceStatus==="VERIFIED"&&
  /^sha256:[a-f0-9]{64}$/.test(String(value.datasetFingerprint||""))&&
  /^sha256:[a-f0-9]{64}$/.test(String(value.predictionFingerprint||""))&&
  /^sha256:[a-f0-9]{64}$/.test(String(value.modelFingerprint||""))),409,
  "Bukti AH tidak memiliki provenance prediksi strict OOS yang terverifikasi.","INTERNAL_AH_INDEPENDENCE_EVIDENCE_INVALID");
 const evaluatedAt=Date.parse(String(value.evaluatedAt||"")),validUntil=Date.parse(String(value.validUntil||""));
 assert(Number.isFinite(evaluatedAt)&&evaluatedAt<=Date.now()+60000,400,
  "Waktu evaluasi kalibrasi tidak valid.","INTERNAL_CALIBRATION_TIMESTAMP_INVALID");
 assert(Number.isFinite(validUntil)&&validUntil>evaluatedAt&&validUntil>Date.now()+30000&&
  validUntil-evaluatedAt<=86400000+60000,409,
  "Bukti kalibrasi internal sudah kedaluwarsa.","INTERNAL_CALIBRATION_STALE");
 assert(value.modelVersion===INTERNAL_CALIBRATION_MODEL_VERSION,400,
  "Versi model kalibrasi tidak dikenal.","INTERNAL_CALIBRATION_MODEL_VERSION_INVALID");
 return {source,competitionId,providerEventId,marketCode,periodCode,lineValue,sampleSize,
  brierSkillScore,logLossSkillScore,brierSkillLower,logLossSkillLower,confidenceLevel,
  bootstrapReplicates,ece,independenceMethod,
  provenanceStatus:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?"VERIFIED":null,
  datasetFingerprint:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?value.datasetFingerprint:null,
  predictionFingerprint:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?value.predictionFingerprint:null,
  modelFingerprint:marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"?value.modelFingerprint:null,
  evaluatedAt:new Date(evaluatedAt).toISOString(),
  validUntil:new Date(validUntil).toISOString(),modelVersion:value.modelVersion};
}

function validateMarketInput(input) {
  assert(input && typeof input==="object",400,"Payload market tidak valid.","INTERNAL_MARKET_INPUT_INVALID");
  const marketCode=String(input.marketCode||"").toUpperCase();
  const definition=MARKET[marketCode];
  assert(definition,400,"Jenis market belum didukung.","INTERNAL_MARKET_UNSUPPORTED");
  const periodCode=String(input.periodCode||"FT").toUpperCase();
  assert(["FT","HT"].includes(periodCode),400,
    "Periode market harus Full Time atau Half Time.",
    "INTERNAL_PERIOD_UNSUPPORTED");
  assert(periodCode!=="HT"||marketCode==="SOCCER_1X2_3WAY",409,
    "HT Asian Handicap dan Over/Under ditutup sampai kalibrasi model tervalidasi.",
    "INTERNAL_HT_MARKET_NOT_CALIBRATED");
  const lineValue=validateLine(marketCode,input.lineValue);
  const marginBps=Number(input.marginBps);
  assert(Number.isSafeInteger(marginBps)&&marginBps>=1&&marginBps<=2500,
    400,"Margin odds harus 1–2500 basis points.","INTERNAL_MARGIN_INVALID");
  const selections=input.selections;
  assert(Array.isArray(selections)&&selections.length===definition.selections.length,400,
    "Jumlah selection tidak sesuai market.","INTERNAL_SELECTIONS_INVALID");
  const normalized=selections.map(item=>({
    key:String(item?.selectionCode||item?.key||"").toUpperCase(),
    fairProbability:Number(item?.fairProbability)
  }));
  assert(normalized.every(item=>definition.selections.includes(item.key)),400,
    "Kode selection tidak sesuai market.","INTERNAL_SELECTION_CODE_INVALID");
  assert(new Set(normalized.map(item=>item.key)).size===normalized.length,400,
    "Selection duplikat.","INTERNAL_SELECTION_DUPLICATE");
  // Never coerce null, empty strings, NaN, or push-only undefined fair prices
  // into a numeric zero and pass them deeper into pricing.
  assert(normalized.every(item=>Number.isFinite(item.fairProbability)&&
    item.fairProbability>0&&item.fairProbability<1),400,
    "Fair probability harus finite dan berada di antara 0 dan 1.",
    "INTERNAL_FAIR_PROBABILITY_INVALID");
  const odds=priceMarket({marketType:marketCode,selections:normalized,marginBps});
  return {marketCode,periodCode,lineValue,marginBps,selections:normalized,odds};
}

export async function createInternalSportsbookMarket({ actorId = null, actorType = "OWNER", input, redisClient = apiRedis }) {
  assert(["OWNER","RISK_ENGINE"].includes(actorType),400,
    "Tipe aktor pricing tidak valid.","INTERNAL_MARKET_ACTOR_INVALID");
  const oddsOrigin=String(input?.oddsOrigin||"OWNER").toUpperCase();
  assert(["OWNER","MODEL"].includes(oddsOrigin),400,
    "Sumber pricing tidak valid.","INTERNAL_MARKET_ORIGIN_INVALID");
  const providerEventId=String(input?.providerEventId||"");
  assert(/^sr:sport_event:\d+$/.test(providerEventId),400,
    "ID pertandingan Sportradar tidak valid.","INTERNAL_EVENT_ID_INVALID");
  const normalized=validateMarketInput(input);
  const pricingEvidence=normalizePricingEvidence(input?.pricingEvidence,actorType);
  const publicationGate=validateMarketPublication({
    providerEventId,marketCode:normalized.marketCode,periodCode:normalized.periodCode,
    lineValue:normalized.lineValue,oddsOrigin
  },pricingEvidence);
  assert(publicationGate.allowed,503,
    "Publikasi market ditolak karena bukti skill atau kalibrasi independen belum memenuhi gate.",
    publicationGate.reason);
  const expirySeconds=Number(input.expirySeconds??300);
  assert(Number.isSafeInteger(expirySeconds)&&expirySeconds>=30&&expirySeconds<=900,400,
    "Masa berlaku odds harus 30–900 detik.","INTERNAL_ODDS_EXPIRY_INVALID");
  const pricingNow=Date.now();
  const requestedExpiryAt=pricingNow+expirySeconds*1000;
  const sourceExpiryAt=pricingEvidence?Date.parse(pricingEvidence.validUntil):Number.POSITIVE_INFINITY;
  const effectiveExpiryAt=Math.min(requestedExpiryAt,sourceExpiryAt);
  assert(effectiveExpiryAt>=pricingNow+30_000,409,
    "Baseline odds sudah melewati batas kesegaran sumber.","INTERNAL_BASELINE_STALE");
  const effectiveOddsExpiresAt=new Date(effectiveExpiryAt);
  const result=await tx(async client=>{
    const event=await client.query(`
      SELECT provider_event_id,sport_id,competition_id,event_status,scheduled_at,snapshot_at,provider_generated_at,
             COALESCE((provider_payload->'sport_event'->>'start_time_confirmed')::boolean,(provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed,
             EXISTS(SELECT 1 FROM sportsbook_internal_betstops b
                    WHERE b.provider_event_id=sportsbook_v2_events.provider_event_id AND b.active=TRUE) AS betstop_active
      FROM sportsbook_v2_events WHERE provider_event_id=$1 FOR SHARE
    `,[providerEventId]);
    assert(event.rowCount===1,404,"Pertandingan tidak ditemukan di feed Soccer v4.","INTERNAL_EVENT_NOT_FOUND");
    const e=event.rows[0];
    assert(oddsOrigin!=="MODEL"||e.competition_id===pricingEvidence?.competitionId,409,
      "Bukti kalibrasi internal tidak cocok dengan kompetisi pertandingan.",
      "INTERNAL_CALIBRATION_COMPETITION_MISMATCH");
    assertFreshFixtureForPricing(e);
    assert(e.sport_id==="sr:sport:1"&&["not_started","scheduled"].includes(String(e.event_status).toLowerCase())&&
      e.start_time_confirmed===true&&e.betstop_active!==true&&
      e.scheduled_at&&new Date(e.scheduled_at)>new Date(),409,
      "Market hanya dapat dibuat untuk pertandingan sepak bola yang belum dimulai.","INTERNAL_EVENT_NOT_PREMATCH");
    // A missing-row SELECT FOR UPDATE does not serialize concurrent creation.
    // Lock the canonical market identity before looking up/inserting the row.
    const marketIdentity = [providerEventId, normalized.marketCode, normalized.periodCode,
      normalized.lineValue ?? "NULL"].join(":");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [marketIdentity]);
    const existing=await client.query(`
      SELECT id,odds_origin,status,odds_expires_at FROM sportsbook_internal_markets
      WHERE provider_event_id=$1 AND market_code=$2 AND period_code=$3
        AND COALESCE(line_value,-999999.0000)=COALESCE($4::numeric,-999999.0000)
      FOR UPDATE
    `,[providerEventId,normalized.marketCode,normalized.periodCode,normalized.lineValue]);
    if(existing.rowCount && oddsOrigin==="MODEL" && existing.rows[0].odds_origin==="OWNER"){
      return {
        marketId:existing.rows[0].id,providerEventId,marketCode:normalized.marketCode,
        periodCode:normalized.periodCode,lineValue:normalized.lineValue,
        skipped:true,reason:"OWNER_PRICED_MARKET"
      };
    }
    const marketId=existing.rows[0]?.id||randomUUID();
    const beforeRows=existing.rowCount?await client.query(`
      SELECT s.id,s.selection_code,s.odds_decimal::text,s.fair_probability::text,
             s.adjusted_probability::text,s.status,
             COALESCE(e.gross_liability,0)::text AS gross_liability
      FROM sportsbook_internal_selections s
      LEFT JOIN sportsbook_internal_exposure e
        ON e.market_id=s.market_id AND e.selection_id=s.id
      WHERE s.market_id=$1
      ORDER BY s.selection_code
      FOR UPDATE OF s
    `,[marketId]):{rows:[]};
    const existingMarketIsCurrent=existing.rowCount===1 &&
      isCurrentInternalMarketForMovementGuard(existing.rows[0]);
    if(existingMarketIsCurrent && beforeRows.rows.length===normalized.selections.length){
      const previousSelections=beforeRows.rows.map(row=>({
        key:row.selection_code,oddsDecimal:Number(row.odds_decimal)
      }));
      const exposureBySelection=Object.fromEntries(beforeRows.rows.map(row=>[
        row.selection_code,Number(row.gross_liability)
      ]));
      const candidate=balanceMarketLiability({
        marketType:normalized.marketCode,selections:normalized.selections,
        marginBps:normalized.marginBps,exposureBySelection
      });
      const movement=evaluateOddsMovement({
        previousSelections,nextSelections:candidate,
        maxMovementBps:getInternalOddsMovementLimitBps()
      });
      if(!movement.allowed)return {
        marketId,providerEventId,marketCode:normalized.marketCode,
        periodCode:normalized.periodCode,lineValue:normalized.lineValue,
        skipped:true,reason:"ODDS_MOVE_LIMIT_EXCEEDED",
        largestMovementBps:movement.largestMovementBps,
        maxMovementBps:movement.maxMovementBps
      };
    }
    if(existing.rowCount && oddsOrigin==="MODEL" && existing.rows[0].odds_origin==="MODEL" &&
       existing.rows[0].status==="ACTIVE" &&
       Date.parse(existing.rows[0].odds_expires_at)>Date.now()+60_000 &&
       beforeRows.rows.length===normalized.selections.length){
      const currentByCode=new Map(beforeRows.rows.map(row=>[row.selection_code,row]));
      const exposureBySelection=Object.fromEntries(beforeRows.rows.map(row=>[
        row.selection_code,Number(row.gross_liability)
      ]));
      const balanced=balanceMarketLiability({
        marketType:normalized.marketCode,selections:normalized.selections,
        marginBps:normalized.marginBps,exposureBySelection
      });
      const unchanged=balanced.every(price=>{
        const previous=currentByCode.get(price.key);
        return previous?.status==="ACTIVE" &&
          Math.abs(Number(price.oddsDecimal)-Number(previous.odds_decimal))<0.01 &&
          Math.abs(price.fairProbability-Number(previous.fair_probability))<0.0001 &&
          Math.abs(price.adjustedProbability-Number(previous.adjusted_probability))<0.0001;
      });
      if(unchanged)return {
        marketId,providerEventId,marketCode:normalized.marketCode,
        periodCode:normalized.periodCode,lineValue:normalized.lineValue,
        skipped:true,reason:"MODEL_ODDS_BELOW_DELTA_AND_FRESH"
      };
    }
    // Preserve the legacy ticket-leg FK without creating provider prices.
    // This row is an identity bridge only; all odds live in internal selections.
    const marketKey="internal:"+marketId;
    const marketDefinition=MARKET[normalized.marketCode];
    await client.query(`
      INSERT INTO sportsbook_v2_markets(
        provider_event_id,provider_market_key,provider_market_id,market_name,
        is_live,is_active,snapshot_at,provider_payload
      ) VALUES($1,$2,$3,$4,FALSE,TRUE,now(),$5::jsonb)
      ON CONFLICT(provider_event_id,provider_market_key) DO UPDATE SET
        provider_market_id=EXCLUDED.provider_market_id,
        market_name=EXCLUDED.market_name,is_live=FALSE,is_active=TRUE,
        snapshot_at=now(),provider_payload=EXCLUDED.provider_payload
    `,[providerEventId,marketKey,"gasterus:"+normalized.marketCode,marketDefinition.name,
      JSON.stringify({source:"gasterus-internal",internalMarketId:marketId,periodCode:normalized.periodCode,lineValue:normalized.lineValue})]);
    if(existing.rowCount){
      await client.query(`
        UPDATE sportsbook_internal_markets
        SET margin_bps=$2,status='ACTIVE',odds_origin=$4,version=version+1,
            odds_expires_at=$3::timestamptz,updated_at=now()
        WHERE id=$1
      `,[marketId,normalized.marginBps,effectiveOddsExpiresAt,oddsOrigin]);
    }else{
      await client.query(`
        INSERT INTO sportsbook_internal_markets(
          id,provider_event_id,market_code,period_code,line_value,margin_bps,status,odds_origin,odds_expires_at
        ) VALUES($1,$2,$3,$4,$5,$6,'ACTIVE',$7,$8::timestamptz)
      `,[marketId,providerEventId,normalized.marketCode,normalized.periodCode,
        normalized.lineValue,normalized.marginBps,oddsOrigin,effectiveOddsExpiresAt]);
    }
    const beforeByCode=new Map(beforeRows.rows.map(row=>[row.selection_code,row]));
    await client.query("UPDATE sportsbook_internal_selections SET status='CLOSED',version=version+1,updated_at=now() WHERE market_id=$1",[marketId]);
    const idByCode=new Map();
    for(const selection of normalized.selections){
      const id=beforeByCode.get(selection.key)?.id||randomUUID();
      const initialOdds=normalized.odds.find(row=>row.key===selection.key);
      const selectionLine=marketSelectionLine(normalized.marketCode,normalized.lineValue,selection.key);
      await client.query(`
        INSERT INTO sportsbook_internal_selections(
          id,market_id,selection_code,fair_probability,odds_decimal,adjusted_probability,
          status,version,line_value,updated_at
        ) VALUES($1,$2,$3,$4,$5,$4,'ACTIVE',1,$6,now())
        ON CONFLICT(market_id,selection_code) DO UPDATE SET
          fair_probability=EXCLUDED.fair_probability,
          odds_decimal=EXCLUDED.odds_decimal,
          adjusted_probability=EXCLUDED.adjusted_probability,
          status='ACTIVE',version=sportsbook_internal_selections.version+1,
          line_value=EXCLUDED.line_value,updated_at=now()
      `,[id,marketId,selection.key,selection.fairProbability,initialOdds.oddsDecimal,selectionLine]);
      idByCode.set(selection.key,id);
      await client.query(`
        INSERT INTO sportsbook_internal_exposure(market_id,selection_id)
        VALUES($1,$2) ON CONFLICT(market_id,selection_id) DO NOTHING
      `,[marketId,id]);
    }
    const exposureResult=await client.query(`
      SELECT s.selection_code,s.fair_probability,s.id,e.gross_liability
      FROM sportsbook_internal_selections s
      JOIN sportsbook_internal_exposure e ON e.market_id=s.market_id AND e.selection_id=s.id
      WHERE s.market_id=$1 AND s.status='ACTIVE'
      ORDER BY s.selection_code
    `,[marketId]);
    const exposureBySelection=Object.fromEntries(exposureResult.rows.map(row=>[
      row.selection_code,Number(row.gross_liability)
    ]));
    assert(normalized.selections.every(row=>Number.isSafeInteger(exposureBySelection[row.key])),500,
      "Data liability market tidak lengkap.","INTERNAL_EXPOSURE_STATE_INVALID");
    const balanced=balanceMarketLiability({
      marketType:normalized.marketCode,selections:normalized.selections,
      marginBps:normalized.marginBps,exposureBySelection
    });
    for(const price of balanced){
      await client.query(`
        UPDATE sportsbook_internal_selections
        SET odds_decimal=$1,adjusted_probability=$2,version=version+1,updated_at=now()
        WHERE id=$3
      `,[price.oddsDecimal,price.adjustedProbability,idByCode.get(price.key)]);
      await client.query(`
        INSERT INTO sportsbook_internal_odds_audit(
          market_id,selection_id,actor_type,actor_id,action,before_state,after_state
        ) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)
      `,[marketId,idByCode.get(price.key),actorType,actorId,
        actorType==="RISK_ENGINE"?"MODEL_PRICED":"MARKET_AUTHORED",
        JSON.stringify(beforeByCode.get(price.key)||null),
        JSON.stringify({...price,marketCode:normalized.marketCode,periodCode:normalized.periodCode,
          lineValue:marketSelectionLine(normalized.marketCode,normalized.lineValue,price.key),pricingEvidence})]);
    }
    return {
      marketId,providerEventId,marketCode:normalized.marketCode,periodCode:normalized.periodCode,
      lineValue:normalized.lineValue,marginBps:normalized.marginBps,pricingEvidence,
      oddsExpiresAt:effectiveOddsExpiresAt.toISOString(),
      selections:balanced.map(row=>({...row,internalSelectionId:idByCode.get(row.key)}))
    };
  });
  if(!result.skipped){
    try{
      const snapshot=await readInternalSportsbookSnapshot({publicOnly:true});
      const published=await publishSportsbookEvent("SNAPSHOT",{...snapshot,reason:"MARKET_UPDATED"},{redisClient});
      if(!published)logger.warn("Sportsbook market snapshot publish unavailable",{providerEventId});
    }catch(error){logger.warn("Sportsbook market snapshot refresh failed",{code:error?.code||"SPORTSBOOK_SNAPSHOT_FAILED"});}
  }
  return result;
}

function ticketFingerprint(stake,legs) {
  const canonical={stake,legs:legs.map(leg=>({
    eventId:leg.providerEventId,marketId:leg.internalMarketId,
    selectionId:leg.internalSelectionId,oddsMicros:String(leg.expectedOddsMicros)
  }))};
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
function mapDuplicate(row,fingerprint) {
  const metadata=asJson(row.metadata);
  assert(metadata.requestFingerprint===fingerprint,409,
    "Idempotency key sudah digunakan untuk tiket berbeda.","SPORTSBOOK_IDEMPOTENCY_CONFLICT");
  return {
    id:row.id,invoice:row.invoice,stake:Number(row.stake),totalOdds:String(row.total_odds),
    potentialPayout:Number(row.potential_payout),status:row.status,
    ledgerTransactionId:row.ledger_transaction_id,
    balanceBefore:Number(row.balance_before),balanceAfter:Number(row.balance_after),duplicate:true
  };
}
function validateTicketLeg(leg) {
  assert(leg&&typeof leg==="object",400,"Pilihan tiket tidak valid.","INTERNAL_TICKET_LEG_INVALID");
  const providerEventId=String(leg.providerEventId||"");
  const internalMarketId=String(leg.internalMarketId||"");
  const internalSelectionId=String(leg.internalSelectionId||"");
  assert(/^sr:sport_event:\d+$/.test(providerEventId),400,"ID event tidak valid.","INTERNAL_EVENT_ID_INVALID");
  assert(/^[0-9a-f-]{36}$/i.test(internalMarketId)&&/^[0-9a-f-]{36}$/i.test(internalSelectionId),400,
    "Identitas market/selection internal tidak valid.","INTERNAL_MARKET_SELECTION_ID_INVALID");
  const expectedOdds=String(leg.expectedOdds??"");
  const expectedOddsMicros=decimalOddsToMicros(expectedOdds);
  return {providerEventId,internalMarketId,internalSelectionId,expectedOdds,expectedOddsMicros};
}

export async function createInternalSportsbookTicket(session,input,{redis,env=process.env,ip=""}={}) {
  assert(Array.isArray(input?.legs)&&input.legs.length>=1&&input.legs.length<=MAX_LEGS,400,
    "Jumlah pilihan tiket tidak valid.","SPORTSBOOK_LEGS_INVALID");
  const limits=getSportsbookTicketLimits(env,input.legs.length);
  const stake=Number(input.stake);
  assert(Number.isSafeInteger(stake)&&stake>0&&stake>=limits.minStakeIdr&&stake<=limits.maxStakeIdr,400,
    "Nominal taruhan di luar batas.","SPORTSBOOK_STAKE_LIMIT");
  const idempotencyKey=String(input.idempotencyKey||"").trim();
  assert(/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey),400,
    "Idempotency key wajib unik dan valid.","SPORTSBOOK_IDEMPOTENCY_KEY_INVALID");
  const legs=input.legs.map(validateTicketLeg);
  const eventIds=legs.map(leg=>leg.providerEventId);
  assert(new Set(eventIds).size===eventIds.length,400,
    "Satu tiket tidak boleh berisi dua pilihan pada pertandingan yang sama.","SPORTSBOOK_DUPLICATE_EVENT");
  const fingerprint=ticketFingerprint(stake,legs);
  const prior=await query(`
    SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
           balance_before,balance_after,metadata
    FROM sportsbook_v2_tickets WHERE member_id=$1 AND idempotency_key=$2
  `,[session.userId,idempotencyKey]);
  if(prior.rows[0])return mapDuplicate(prior.rows[0],fingerprint);

  const readiness = await getInternalSportsbookReadiness({redis,env});
  assert(readiness.enabled===true,503,
    "Penerimaan taruhan belum memenuhi seluruh pemeriksaan operasional dan keuangan.",
    "SPORTSBOOK_BET_ACCEPTANCE_NOT_READY",readiness);
  await assertNoPendingSportsbookEventReview(query,eventIds);
  const ticketId=randomUUID();
  const invoice="SB-"+Date.now()+"-"+ticketId.slice(0,8).toUpperCase();
  const result=await tx(async client=>{
    const duplicate=await client.query(`
      SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
             balance_before,balance_after,metadata
      FROM sportsbook_v2_tickets
      WHERE member_id=$1 AND idempotency_key=$2 FOR UPDATE
    `,[session.userId,idempotencyKey]);
    if(duplicate.rows[0])return mapDuplicate(duplicate.rows[0],fingerprint);

    // Acquire ledger rows before event/market/selection/exposure locks.
    // The transactional result-review guard runs only after the event rows are
    // locked FOR UPDATE below; taking FOR SHARE first would let two concurrent
    // acceptances deadlock while upgrading shared event locks after locking the
    // same member ledger account.
    // Settlement follows the same order: member account -> sportsbook system
    // accounts -> ticket legs/selections -> exposure. This prevents the
    // exposure <-> SPORTSBOOK_HOLD lock inversion under concurrent settlement.
    const account=await memberAccount(client,session.userId,true);
    // A concurrent request may have passed the first duplicate lookup before
    // the winning request committed. The member-account lock serializes those
    // requests; recheck now, before validating odds that the winner may reprice.
    const duplicateAfterMemberLock=await client.query(`
      SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
             balance_before,balance_after,metadata
      FROM sportsbook_v2_tickets
      WHERE member_id=$1 AND idempotency_key=$2 FOR UPDATE
    `,[session.userId,idempotencyKey]);
    if(duplicateAfterMemberLock.rows[0]){
      return mapDuplicate(duplicateAfterMemberLock.rows[0],fingerprint);
    }
    await ensureSystemAccounts(client);
    const requiredLedgerCodes = [
      SYSTEM_ACCOUNTS.CLEARING,
      SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE
    ];
    const lockedLedgerAccounts=await client.query(`
      SELECT account_code
      FROM ledger_accounts
      WHERE account_code=ANY($1::text[])
      ORDER BY account_code
      FOR UPDATE
    `,[requiredLedgerCodes]);
    assert(lockedLedgerAccounts.rowCount===requiredLedgerCodes.length,503,
      "Akun ledger sportsbook tidak lengkap.","SPORTSBOOK_LEDGER_ACCOUNTS_UNAVAILABLE");
    // Serialize all tickets sharing an event before reading aggregate event risk.
    // Stable ordering prevents deadlocks for parlays spanning multiple events.
    const lockedEventIds=[...new Set(legs.map(leg=>leg.providerEventId))].sort();
    for(const eventId of lockedEventIds){
      const eventLock=await client.query(
        "SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1 FOR UPDATE",
        [eventId]
      );
      assert(eventLock.rowCount===1,409,"Pertandingan tidak ditemukan.","INTERNAL_EVENT_NOT_FOUND");
    }
    // Recheck under the event write lock so result ingestion/review cannot race
    // acceptance, while preserving the global account -> event lock order.
    await assertNoPendingSportsbookEventReview(client,eventIds);
    const resolved=[];
    const ordered=[...legs].sort((a,b)=>
      a.internalMarketId.localeCompare(b.internalMarketId)||a.internalSelectionId.localeCompare(b.internalSelectionId));
    const locked=new Map();
    for(const leg of ordered){
      const result=await client.query(`
        SELECT e.provider_event_id,e.sport_id,e.event_status,e.scheduled_at,e.snapshot_at,e.provider_generated_at,
               COALESCE((e.provider_payload->'sport_event'->>'start_time_confirmed')::boolean,(e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed,
               COALESCE(NULLIF(e.provider_payload->>'replacedBy',''),NULLIF(e.provider_payload->'sport_event'->>'replaced_by','')) AS replaced_by,
               m.id AS market_id,m.market_code,m.period_code,m.line_value AS market_line_value,
               m.margin_bps,m.status AS market_status,m.version AS market_version,m.odds_expires_at,
               m.odds_origin AS market_odds_origin,evidence.pricing_evidence,
               s.id AS selection_id,s.selection_code,s.line_value AS line_value,
               s.odds_decimal::text AS odds_decimal,s.status AS selection_status,s.version AS selection_version,
               EXISTS(SELECT 1 FROM sportsbook_internal_betstops b
                      WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active
        FROM sportsbook_v2_events e
        JOIN sportsbook_internal_markets m ON m.provider_event_id=e.provider_event_id
        JOIN sportsbook_internal_selections s ON s.market_id=m.id
        LEFT JOIN LATERAL (
          SELECT a.after_state->'pricingEvidence' AS pricing_evidence
          FROM sportsbook_internal_odds_audit a
          WHERE a.market_id=m.id AND a.action='MODEL_PRICED'
            AND a.after_state->'pricingEvidence' IS NOT NULL
          ORDER BY a.created_at DESC,a.id DESC
          LIMIT 1
        ) evidence ON TRUE
        WHERE e.provider_event_id=$1 AND m.id=$2 AND s.id=$3
        FOR UPDATE OF m,s
      `,[leg.providerEventId,leg.internalMarketId,leg.internalSelectionId]);
      assert(result.rowCount===1,409,"Harga internal tidak ditemukan atau sudah diubah.","INTERNAL_PRICE_UNAVAILABLE");
      const row=result.rows[0];
      assertFreshFixtureForPricing(row);
      assert(row.period_code!=="HT"||row.market_code==="SOCCER_1X2_3WAY",409,
        "HT Asian Handicap dan Over/Under ditutup sampai kalibrasi model tervalidasi.",
        "INTERNAL_HT_MARKET_NOT_CALIBRATED");
      assert(row.sport_id==="sr:sport:1",409,"Olahraga belum diaktifkan.","SPORTSBOOK_SPORT_UNSUPPORTED");
      const scheduledAt=Date.parse(row.scheduled_at);
      assert(Number.isFinite(scheduledAt)&&scheduledAt-Date.now()>5*60_000,409,
        "Taruhan ditutup lima menit sebelum kick-off.","SPORTSBOOK_KICKOFF_CUTOFF");
      assertMarketAcceptingBets({
        marketActive:row.market_status==="ACTIVE",
        eventStatus:row.event_status,betstopActive:row.betstop_active,
        oddsStatus:row.selection_status,oddsExpiresAt:row.odds_expires_at
      });
      const pricingGate=validateMarketPublication({
        providerEventId:row.provider_event_id,marketCode:row.market_code,
        periodCode:row.period_code,lineValue:row.market_line_value,
        oddsOrigin:row.market_odds_origin
      },row.pricing_evidence,{publicationEnabled:env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED==="true",now:Date.now()});
      assert(pricingGate.allowed,409,
        "Harga market tidak memiliki bukti skill yang masih valid.",
        "INTERNAL_PRICING_EVIDENCE_INVALID",{reason:pricingGate.reason});
      assert(row.start_time_confirmed===true&&!row.replaced_by,409,
        "Jadwal belum dikonfirmasi atau event telah diganti oleh feed Soccer v4.","SPORTSBOOK_SCHEDULE_UNCONFIRMED");
      const actual=decimalOddsToMicros(row.odds_decimal);
      assert(actual===leg.expectedOddsMicros,409,
        "Odds berubah. Muat ulang harga terbaru sebelum mengirim tiket.","SPORTSBOOK_PRICE_CHANGED");
      resolved.push({...leg,row});
      locked.set(row.market_id,true);
    }
    // Every ticket leg must belong to a fixture with a complete, currently bettable FT market set.
    // Lock all relevant market/selection rows in deterministic order so concurrent
    // suspension, expiry, or repricing cannot invalidate coverage between check and debit.
    const coverageOutcomeTypes={
      HOME:"home",DRAW:"draw",AWAY:"away",
      HOME_HANDICAP:"home_handicap",AWAY_HANDICAP:"away_handicap",
      OVER:"over",UNDER:"under"
    };
    for(const eventId of lockedEventIds){
      const eventRow=resolved.find(item=>item.row.provider_event_id===eventId)?.row;
      assert(eventRow,409,"Data pertandingan tiket tidak tersedia.","INTERNAL_EVENT_NOT_FOUND");
      const coverageResult=await client.query(`
        SELECT m.id AS market_id,m.market_code,m.period_code,m.line_value AS market_line_value,
               m.status AS market_status,m.odds_expires_at,m.odds_origin AS market_odds_origin,
               evidence.pricing_evidence,
               s.selection_code,s.odds_decimal::text AS odds_decimal,s.status AS selection_status
        FROM sportsbook_internal_markets m
        JOIN sportsbook_internal_selections s ON s.market_id=m.id
        LEFT JOIN LATERAL (
          SELECT a.after_state->'pricingEvidence' AS pricing_evidence
          FROM sportsbook_internal_odds_audit a
          WHERE a.market_id=m.id AND a.action='MODEL_PRICED'
            AND a.after_state->'pricingEvidence' IS NOT NULL
          ORDER BY a.created_at DESC,a.id DESC
          LIMIT 1
        ) evidence ON TRUE
        WHERE m.provider_event_id=$1 AND m.period_code='FT'
          AND m.market_code=ANY($2::text[])
        ORDER BY m.market_code,m.line_value,s.selection_code
        FOR UPDATE OF m,s
      `,[eventId,Object.keys(MARKET)]);
      const marketMap=new Map();
      for(const row of coverageResult.rows){
        let market=marketMap.get(row.market_id);
        if(!market){
          const pricingGate=validateMarketPublication({
            providerEventId:eventId,marketCode:row.market_code,
            periodCode:row.period_code,lineValue:row.market_line_value,
            oddsOrigin:row.market_odds_origin
          },row.pricing_evidence,{publicationEnabled:env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED==="true",now:Date.now()});
          market={
            marketCode:row.market_code,periodCode:row.period_code,
            lineValue:row.market_line_value===null?null:String(row.market_line_value),
            isActive:row.market_status==="ACTIVE"&&pricingGate.allowed,
            oddsExpiresAt:row.odds_expires_at,
            books:[{id:"GASTERUS",outcomes:[]}]
          };
          marketMap.set(row.market_id,market);
        }
        const type=coverageOutcomeTypes[row.selection_code];
        if(type)market.books[0].outcomes.push({
          type,bettable:row.selection_status==="ACTIVE",
          oddsDecimal:Number(row.odds_decimal)
        });
      }
      const fixtureCoverage={
        status:eventRow.event_status,scheduled:eventRow.scheduled_at,
        startTimeConfirmed:eventRow.start_time_confirmed===true,
        replacedBy:eventRow.replaced_by||null,
        betstopActive:eventRow.betstop_active===true,
        markets:[...marketMap.values()]
      };
      assert(hasCompleteBettableMarketSet(fixtureCoverage,Date.now()),409,
        "Pertandingan belum memiliki seluruh market FT yang lengkap dan aktif.",
        "SPORTSBOOK_FIXTURE_MARKET_COVERAGE_INCOMPLETE",{providerEventId:eventId});
    }

    const amounts=calculateSportsbookBetAmounts(stake,resolved.map(item=>item.row.odds_decimal),limits.maxPayoutIdr,limits.label);
    const riskLimits = readSportsbookRiskGuardLimits(env);
    assert(riskLimits.configured,503,
      "Batas risiko sportsbook belum dikonfigurasi.","SPORTSBOOK_RISK_LIMITS_NOT_CONFIGURED");
    const newLiability = amounts.potentialPayout - stake;
    const memberExposureResult = await client.query(`
      SELECT COALESCE(SUM(GREATEST(potential_payout-stake,0)),0)::bigint AS exposure
      FROM sportsbook_v2_tickets
      WHERE member_id=$1 AND status='OPEN'
    `,[session.userId]);
    const currentMemberExposure = Number(memberExposureResult.rows[0]?.exposure);
    assert(Number.isSafeInteger(currentMemberExposure) && currentMemberExposure >= 0,503,
      "Eksposur member tidak dapat diverifikasi.","SPORTSBOOK_MEMBER_EXPOSURE_UNAVAILABLE");
    const effectiveMaxStake = Math.min(riskLimits.maxStake,limits.maxStakeIdr);
    for (const marketId of new Set(resolved.map(item=>item.row.market_id))) {
      // The market row is already locked above. Lock its per-selection exposure rows too,
      // then compute projected worst-case liability across mutually exclusive outcomes.
      const exposureRows = await client.query(`
        SELECT s.selection_code,e.gross_liability::bigint AS gross_liability
        FROM sportsbook_internal_selections s
        JOIN sportsbook_internal_exposure e
          ON e.market_id=s.market_id AND e.selection_id=s.id
        WHERE s.market_id=$1 AND s.status='ACTIVE'
        ORDER BY s.selection_code
        FOR UPDATE OF e,s
      `,[marketId]);
      const projectedBySelection = new Map();
      for (const row of exposureRows.rows) {
        const liability = Number(row.gross_liability);
        assert(Number.isSafeInteger(liability) && liability >= 0,503,
          "Liabilitas market tidak dapat diverifikasi.","SPORTSBOOK_MARKET_LIABILITY_UNAVAILABLE");
        projectedBySelection.set(row.selection_code,liability);
      }
      for (const item of resolved.filter(item=>item.row.market_id===marketId)) {
        const current = projectedBySelection.get(item.row.selection_code);
        assert(Number.isSafeInteger(current) && current >= 0,503,
          "Eksposur selection tidak tersedia.","SPORTSBOOK_MARKET_LIABILITY_UNAVAILABLE");
        const projected = current + newLiability;
        assert(Number.isSafeInteger(projected),503,
          "Liabilitas market melampaui rentang numerik.","SPORTSBOOK_MARKET_LIABILITY_UNAVAILABLE");
        projectedBySelection.set(item.row.selection_code,projected);
      }
      const projectedMarketLiability = Math.max(0,...projectedBySelection.values());
      try {
        assertSportsbookRiskExposure({
          stake,maxStake:effectiveMaxStake,
          currentMemberExposure,newMemberExposure:newLiability,
          maxMemberExposure:riskLimits.maxMemberExposure,
          currentMarketLiability:0,newMarketLiability:projectedMarketLiability,
          maxMarketLiability:riskLimits.maxMarketLiability
        });
      } catch (error) {
        const status = error?.code === "SPORTSBOOK_RISK_LIMIT_CONFIG_INVALID" ? 503 : 409;
        fail(status,"Batas risiko sportsbook terlampaui.",error?.code||"SPORTSBOOK_RISK_LIMIT_REJECTED");
      }
    }
    for(const eventId of lockedEventIds){
      const eventExposureResult=await client.query(`
        SELECT COALESCE(SUM(market_liability),0)::text AS exposure
        FROM (
          SELECT m.id,MAX(COALESCE(exposure.gross_liability,0)::bigint) AS market_liability
          FROM sportsbook_internal_markets m
          LEFT JOIN sportsbook_internal_selections selection
            ON selection.market_id=m.id
          LEFT JOIN sportsbook_internal_exposure exposure
            ON exposure.market_id=m.id AND exposure.selection_id=selection.id
          WHERE m.provider_event_id=$1
          GROUP BY m.id
        ) event_markets
      `,[eventId]);
      const currentEventLiability=Number(eventExposureResult.rows[0]?.exposure);
      assert(Number.isSafeInteger(currentEventLiability)&&currentEventLiability>=0,503,
        "Liabilitas event tidak dapat diverifikasi.","SPORTSBOOK_EVENT_LIABILITY_UNAVAILABLE");
      const affectedMarketCount=new Set(resolved
        .filter(item=>item.row.provider_event_id===eventId)
        .map(item=>item.row.market_id)).size;
      const newEventLiability=newLiability*affectedMarketCount;
      assert(Number.isSafeInteger(newEventLiability),503,
        "Liabilitas event melampaui rentang numerik.","SPORTSBOOK_EVENT_LIABILITY_UNAVAILABLE");
      try{
        assertSportsbookEventLiability({
          currentEventLiability,newEventLiability,
          maxEventLiability:riskLimits.maxEventLiability
        });
      }catch(error){
        const status=error?.code==="SPORTSBOOK_EVENT_LIABILITY_CONFIG_INVALID"?503:409;
        fail(status,"Batas liabilitas pertandingan terlampaui.",
          error?.code||"SPORTSBOOK_EVENT_LIABILITY_REJECTED");
      }
    }
    const metadata={
      requestFingerprint:fingerprint,provider:"gasterus-internal",
      pricingSource:"gasterus-internal",acceptedIp:String(ip||"").slice(0,64),
      acceptedLegCount:resolved.length,
      internalMarketVersions:resolved.map(item=>({marketId:item.internalMarketId,marketVersion:String(item.row.market_version),selectionVersion:String(item.row.selection_version)}))
    };
    const inserted=await client.query(`
      INSERT INTO sportsbook_v2_tickets(
        id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
        balance_before,balance_after,metadata
      ) VALUES($1,$2,$3,$4,$5,$6,'OPEN',$7,$8,$8,$9::jsonb)
      ON CONFLICT(member_id,idempotency_key) DO NOTHING RETURNING id
    `,[ticketId,invoice,session.userId,stake,amounts.totalOdds,amounts.potentialPayout,
      idempotencyKey,Number(account.current_balance),JSON.stringify(metadata)]);
    if(!inserted.rowCount){
      const retry=await client.query(`
        SELECT id,invoice,stake,total_odds,potential_payout,status,ledger_transaction_id,
               balance_before,balance_after,metadata FROM sportsbook_v2_tickets
        WHERE member_id=$1 AND idempotency_key=$2 FOR UPDATE
      `,[session.userId,idempotencyKey]);
      assert(retry.rows[0],409,"Konflik idempotensi; kirim ulang dengan key baru.","SPORTSBOOK_IDEMPOTENCY_CONFLICT");
      return mapDuplicate(retry.rows[0],fingerprint);
    }
    await enforceResponsiblePlay(session.userId,{
      kind:"BET",amount:stake,client,sessionCreatedAt:session.createdAt
    });

    for(let index=0;index<resolved.length;index++){
      const {row}=resolved[index];
      const definition=MARKET[row.market_code];
      const selectionCode=row.selection_code;
      await client.query(`
        INSERT INTO sportsbook_v2_ticket_legs(
          id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
          provider_market_name,provider_book_id,provider_book_name,provider_selection_key,
          provider_outcome_name,provider_outcome_type,provider_product,accepted_odds,source_updated_at,
          price_received_at,market_code,outcome_code,settlement_rule,mapping_version,line_value,period_code,
          internal_market_id,internal_selection_id,pricing_source
        ) VALUES($1,$2,$3,$4,$5,$6,$7,'GASTERUS','GASTERUS Internal',$8,$9,$10,
          'gasterus-internal',$11,now(),now(),$12,$13,$12,1,$14,$15,$16,$17,'gasterus-internal')
      `,[
        randomUUID(),ticketId,index+1,row.provider_event_id,"internal:"+row.market_id,
        definition.id,definition.name,"internal:"+row.selection_id,LABEL[selectionCode],
        selectionCode.toLowerCase(),row.odds_decimal,row.market_code,selectionCode,
        row.line_value,row.period_code,row.market_id,row.selection_id
      ]);
    }

    const ledger=await postTransfer(client,{
      memberId:session.userId,systemCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      memberDelta:-stake,type:"SPORTSBOOK_BET_PLACED",
      referenceType:"SPORTSBOOK_TICKET",referenceId:ticketId,
      idempotencyKey:"sportsbook:ticket:"+ticketId+":placed",
      metadata:{invoice,stake,totalOdds:amounts.totalOdds,potentialPayout:amounts.potentialPayout,pricingSource:"gasterus-internal"},
      actorId:session.userId
    });
    assert(ledger.duplicate!==true&&ledger.transactionId,500,
      "Ledger menolak transaksi tiket.","SPORTSBOOK_LEDGER_IDEMPOTENCY_CONFLICT");
    const profitReserve=amounts.potentialPayout-stake;
    if(profitReserve>0){
      try{
        const reserve=await postSystemTransfer(client,{
          fromCode:SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
          toCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,amount:profitReserve,
          type:"SPORTSBOOK_PAYOUT_RESERVE",referenceType:"SPORTSBOOK_TICKET",
          referenceId:ticketId,idempotencyKey:"sportsbook:ticket:"+ticketId+":reserve",
          metadata:{invoice,stake,potentialPayout:amounts.potentialPayout,profitReserve},
          actorId:session.userId,requireFromAvailable:true
        });
        assert(reserve.duplicate!==true&&reserve.transactionId,500,
          "Dana risk reserve gagal dikunci.","SPORTSBOOK_RISK_RESERVE_FAILED");
      }catch(error){
        if(error?.code==="SYSTEM_ACCOUNT_INSUFFICIENT")fail(503,
          "Cadangan risiko sportsbook tidak mencukupi. Saldo dan tiket tidak berubah.",
          "SPORTSBOOK_RISK_RESERVE_INSUFFICIENT");
        throw error;
      }
    }

    // Persist exposure and immediately reprice the whole market for subsequent tickets.
    const marketIds=[...new Set(resolved.map(item=>item.row.market_id))];
    for(const marketId of marketIds){
      const market=resolved.find(item=>item.row.market_id===marketId).row;
      const selectionRows=await client.query(`
        SELECT s.id,s.selection_code,s.fair_probability,s.odds_decimal::text AS odds_decimal,e.gross_liability
        FROM sportsbook_internal_selections s
        JOIN sportsbook_internal_exposure e ON e.market_id=s.market_id AND e.selection_id=s.id
        WHERE s.market_id=$1 AND s.status='ACTIVE'
        ORDER BY s.selection_code FOR UPDATE OF e,s
      `,[marketId]);
      const exposureBySelection=Object.fromEntries(selectionRows.rows.map(row=>[
        row.selection_code,Number(row.gross_liability)
      ]));
      for(const leg of resolved.filter(item=>item.row.market_id===marketId)){
        const liability=amounts.potentialPayout-stake;
        await client.query(`
          UPDATE sportsbook_internal_exposure
          SET stake_total=stake_total+$1,gross_liability=gross_liability+$2,updated_at=now()
          WHERE market_id=$3 AND selection_id=$4
        `,[stake,liability,marketId,leg.row.selection_id]);
        exposureBySelection[leg.row.selection_code]+=liability;
      }
      const selections=selectionRows.rows.map(row=>({
        key:row.selection_code,fairProbability:Number(row.fair_probability)
      }));
      const rebalanced=balanceMarketLiability({
        marketType:market.market_code,selections,marginBps:Number(market.margin_bps),
        exposureBySelection
      });
      const movement=evaluateOddsMovement({
        previousSelections:selectionRows.rows.map(row=>({
          key:row.selection_code,oddsDecimal:Number(row.odds_decimal)
        })),
        nextSelections:rebalanced,
        maxMovementBps:getInternalOddsMovementLimitBps()
      });
      assert(movement.allowed,409,
        "Perubahan harga akibat penyeimbangan liability melampaui batas; transaksi tiket dibatalkan.",
        "SPORTSBOOK_ODDS_MOVEMENT_LIMIT_EXCEEDED",{
          largestMovementBps:movement.largestMovementBps,
          maxMovementBps:movement.maxMovementBps
        });
      for(const price of rebalanced){
        const before=selectionRows.rows.find(row=>row.selection_code===price.key);
        await client.query(`
          UPDATE sportsbook_internal_selections
          SET odds_decimal=$1,adjusted_probability=$2,version=version+1,updated_at=now()
          WHERE market_id=$3 AND selection_code=$4
        `,[price.oddsDecimal,price.adjustedProbability,marketId,price.key]);
        await client.query(`
          INSERT INTO sportsbook_internal_odds_audit(
            market_id,selection_id,actor_type,action,before_state,after_state
          ) VALUES($1,$2,'RISK_ENGINE','LIABILITY_REPRICE',$3::jsonb,$4::jsonb)
        `,[marketId,before.id,JSON.stringify({oddsDecimal:before.odds_decimal,grossLiability:before.gross_liability}),
          JSON.stringify(price)]);
      }
      // Liability repricing must not extend the owner's original odds expiry.
      await client.query(`
        UPDATE sportsbook_internal_markets
        SET version=version+1,updated_at=now()
        WHERE id=$1
      `,[marketId]);
    }
    const ticketUpdate=await client.query(`
      UPDATE sportsbook_v2_tickets
      SET ledger_transaction_id=$1,balance_before=$2,balance_after=$3
      WHERE id=$4 AND status='OPEN' RETURNING id
    `,[ledger.transactionId,ledger.before,ledger.after,ticketId]);
    assert(ticketUpdate.rowCount===1,500,"Status tiket berubah saat diterima.","SPORTSBOOK_TICKET_STATE_CONFLICT");
    await audit({
      actorId:session.userId,actorRole:"MEMBER",action:"SPORTSBOOK_BET_ACCEPTED",
      targetType:"SPORTSBOOK_TICKET",targetId:ticketId,
      details:{invoice,stake,totalOdds:amounts.totalOdds,potentialPayout:amounts.potentialPayout,
        legs:resolved.length,pricingSource:"gasterus-internal"},
      ip,client
    });
    return {
      id:ticketId,invoice,stake,totalOdds:amounts.totalOdds,potentialPayout:amounts.potentialPayout,
      status:"OPEN",ledgerTransactionId:ledger.transactionId,
      balanceBefore:ledger.before,balanceAfter:ledger.after,duplicate:false
    };
  });
  if(!result.duplicate){
    try{
      const snapshot=await readInternalSportsbookSnapshot({publicOnly:true});
      const published=await publishSportsbookEvent("SNAPSHOT",{...snapshot,reason:"TICKET_ACCEPTED"});
      if(!published)logger.warn("Sportsbook ticket snapshot publish unavailable");
    }catch(error){logger.warn("Sportsbook ticket snapshot refresh failed",{code:error?.code||"SPORTSBOOK_SNAPSHOT_FAILED"});}
  }
  return result;
}

export async function recordInternalBetstop({eventId,incidentType,reason,sourceEventKey,redisClient=apiRedis}) {
  const stop=createAutoBetstop({eventId,incidentType,reason});
  assert(typeof sourceEventKey==="string"&&sourceEventKey.trim().length>=8&&sourceEventKey.length<=256,
    400,"Kunci insiden tidak valid.","INTERNAL_BETSTOP_SOURCE_KEY_INVALID");
  const result=await tx(async client=>{
    // Serialize incident suspension against ticket acceptance's FOR SHARE
    // event guard, so a detected incident cannot race a new debit.
    const event = await client.query(
      "SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1 FOR UPDATE",
      [eventId]
    );
    assert(event.rowCount===1,404,"Pertandingan tidak ditemukan.","INTERNAL_EVENT_NOT_FOUND");
    await client.query(`
      INSERT INTO sportsbook_internal_betstops(
        id,provider_event_id,incident_type,reason,active,source_event_key
      ) VALUES($1,$2,$3,$4,TRUE,$5)
      ON CONFLICT(source_event_key) DO NOTHING
    `,[stop.id,eventId,incidentType,stop.reason,sourceEventKey]);
    await client.query(`
      UPDATE sportsbook_internal_markets SET status='SUSPENDED',version=version+1,updated_at=now()
      WHERE provider_event_id=$1 AND status='ACTIVE'
    `,[eventId]);
    await client.query(`
      UPDATE sportsbook_v2_markets SET is_active=FALSE,snapshot_at=now()
      WHERE provider_event_id=$1 AND provider_market_key LIKE 'internal:%'
    `,[eventId]);
    return {eventId,active:true,incidentType,sourceEventKey};
  });
  const published=await publishSportsbookEvent("MARKET_STATUS",{eventId,betstopActive:true,requiresReprice:false,marketStatus:"SUSPENDED"},{redisClient});
  if(!published)logger.warn("Sportsbook betstop publish unavailable",{eventId});
  return result;
}

export async function clearInternalBetstop({eventId,actorId,reason}) {
  assert(typeof eventId==="string"&&/^sr:sport_event:\d+$/.test(eventId),400,
    "ID event tidak valid.","INTERNAL_EVENT_ID_INVALID");
  const note=String(reason||"").trim();
  assert(note.length>=20&&note.length<=500,400,"Alasan pembukaan kembali wajib 20–500 karakter.","INTERNAL_BETSTOP_CLEAR_REASON_INVALID");
  const result=await tx(async client=>{
    const stops=await client.query(`
      UPDATE sportsbook_internal_betstops SET active=FALSE,cleared_at=now(),cleared_by=$2
      WHERE provider_event_id=$1 AND active=TRUE RETURNING id
    `,[eventId,actorId]);
    await client.query(`
      INSERT INTO sportsbook_internal_odds_audit(market_id,actor_type,actor_id,action,after_state)
      SELECT id,'OWNER',$2,'BETSTOP_CLEARED',jsonb_build_object('reason',$3,'clearedCount',$4)
      FROM sportsbook_internal_markets WHERE provider_event_id=$1
    `,[eventId,actorId,note,stops.rowCount]);
    if(stops.rowCount){
      // Require a fresh owner price publish after incident; never silently resume stale odds.
      await client.query(`
        UPDATE sportsbook_internal_markets SET status='SUSPENDED',version=version+1,updated_at=now()
        WHERE provider_event_id=$1
      `,[eventId]);
    }
    return {eventId,cleared:stops.rowCount,requiresReprice:true};
  });
  if(result.cleared>0){
    const published=await publishSportsbookEvent("MARKET_STATUS",{eventId,betstopActive:false,requiresReprice:true,marketStatus:"SUSPENDED"});
    if(!published)logger.warn("Sportsbook betstop clear publish unavailable",{eventId});
  }
  return result;
}
