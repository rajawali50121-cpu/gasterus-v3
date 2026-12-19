import { query } from "../db.js";
import { AppError, assert } from "../errors.js";

const MAX_LEGS = 10;
const ODDS_SCALE = 1_000_000n;
function safeIntegerEnv(env, name) {
  const value = String(env[name] ?? "").trim();
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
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


export async function assertNoPendingSportsbookEventReview(client, eventIds) {
  const runQuery = typeof client === "function"
    ? client
    : client && typeof client.query === "function"
      ? client.query.bind(client)
      : null;
  assert(typeof runQuery === "function" &&
    Array.isArray(eventIds) && eventIds.length > 0 &&
    eventIds.every(id => typeof id === "string" && /^sr:sport_event:\d+$/.test(id)),
  500, "Identitas event untuk pemeriksaan review tidak valid.", "SPORTSBOOK_REVIEW_EVENT_IDS_INVALID");
  let result;
  try {
    // Inside the acceptance transaction, serialize against result ingestion.
    // The result worker takes FOR UPDATE on these same event rows before writing
    // a review event, so the final check cannot race a just-arriving correction.
    if (typeof client !== "function") {
      await runQuery(`
        SELECT provider_event_id
        FROM sportsbook_v2_events
        WHERE regexp_replace(provider_event_id,'^sr:match:','sr:sport_event:')=ANY($1::text[])
        ORDER BY provider_event_id
        FOR SHARE
      `, [eventIds]);
    }
    result = await runQuery(`
      SELECT provider_event_id,review_reason
      FROM sportsbook_v2_result_review_events
      WHERE provider_event_id=ANY($1::text[])
      ORDER BY review_detected_at ASC
      LIMIT 1
    `, [eventIds]);
  } catch (error) {
    throw new AppError(503,
      "Status review hasil tidak dapat dibaca. Penerimaan taruhan dihentikan demi keamanan.",
      "SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE",
      {cause:error?.code || "DATABASE_READ_FAILED"}
    );
  }
  const pending = result.rows[0];
  if (pending) {
    throw new AppError(409,
      "Pertandingan ini sedang menunggu pemeriksaan Owner dan belum dapat menerima taruhan.",
      "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING",
      {providerEventId:pending.provider_event_id,reviewReason:pending.review_reason}
    );
  }
  return true;
}

export async function listMemberSportsbookTickets(memberId, { limit = 20, offset = 0 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
  const safeOffset = Number.isInteger(offset) ? Math.max(0, offset) : 0;
  const result = await query(`
    SELECT t.id,t.invoice,t.stake,t.total_odds::text AS total_odds,
           t.potential_payout,t.status,t.accepted_at,t.settled_at,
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
