import { query, tx } from "./db.js";
import { AppError } from "./errors.js";
import { logger } from "./logger.js";

const OUTBOX_BATCH_SIZE = 20;
const MAX_ATTEMPTS = 12;
const POLL_INTERVAL_MS = 5000;
const LOCK_TIMEOUT = "5 minutes";
const SUPABASE_TABLES = Object.freeze({
  betting: { name: "member_betting_history", order: "accepted_at.desc" },
  payouts: { name: "member_payout_history", order: "occurred_at.desc" },
  transactions: { name: "member_transaction_history", order: "occurred_at.desc" },
  walletRequests: { name: "member_wallet_request_history", order: "created_at.desc" }
});
const SPORTSBOOK_PAYOUT_TYPES = [
  "SPORTSBOOK_BET_PAYOUT",
  "SPORTSBOOK_BET_VOID_REFUND",
  "SPORTSBOOK_BET_PUSH_RETURN",
  "SPORTSBOOK_BET_PARTIAL_LOSS_RETURN",
  "SPORTSBOOK_BET_MANUAL_VOID_REFUND"
];
const LEGACY_PAYOUT_TYPES = ["BET_PAYOUT", "BET_VOID_REFUND"];

const isSupabasePrimaryDatabase = () =>
  String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase() === "supabase";

export const isSupabaseMemberHistorySyncEnabled = () =>
  !isSupabasePrimaryDatabase() &&
  String(process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED || "").trim().toLowerCase() === "true";

export const isSupabaseMemberHistoryReadsEnabled = () =>
  !isSupabasePrimaryDatabase() &&
  String(process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED || "").trim().toLowerCase() === "true";

function supabaseConfig() {
  const rawUrl = String(process.env.SUPABASE_URL || "").trim();
  const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!rawUrl || !serviceRoleKey) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) return null;
    return { restUrl: parsed.origin + "/rest/v1", serviceRoleKey };
  } catch {
    return null;
  }
}

function safeErrorCode(error) {
  if (Number.isInteger(error?.status)) return `HTTP_${error.status}`;
  const code = String(error?.code || "SYNC_FAILED");
  return /^[A-Z0-9_]{1,48}$/.test(code) ? code : "SYNC_FAILED";
}

export function classifyMemberPayout(row) {
  const amount = Number(row?.member_amount_signed);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const transactionType = String(row.transaction_type || "");
  const referenceType = String(row.reference_type || "");
  if (referenceType === "SPORTSBOOK_TICKET_MANUAL_VOID_REFUND" &&
      transactionType === "SPORTSBOOK_BET_MANUAL_VOID_REFUND") {
    return { sourceType: "SPORTSBOOK_MANUAL_REFUND" };
  }
  if (referenceType === "SPORTSBOOK_TICKET_SETTLEMENT" &&
      SPORTSBOOK_PAYOUT_TYPES.includes(transactionType)) {
    return { sourceType: "SPORTSBOOK_SETTLEMENT" };
  }
  if (referenceType === "BET_ORDER" && LEGACY_PAYOUT_TYPES.includes(transactionType)) {
    return { sourceType: "LEGACY_BET_PAYOUT" };
  }
  return null;
}

async function supabaseFetch(path, { method = "GET", body, prefer, headers = {} } = {}) {
  const config = supabaseConfig();
  if (!config) throw new AppError(503, "Sinkronisasi riwayat belum dikonfigurasi.", "SUPABASE_HISTORY_NOT_CONFIGURED");
  const response = await fetch(`${config.restUrl}/${path}`, {
    method,
    headers: {
      apikey: config.serviceRoleKey,
      authorization: `Bearer ${config.serviceRoleKey}`,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(prefer ? { prefer } : {}),
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const error = new Error("Supabase member history request failed");
    error.status = response.status;
    throw error;
  }
  return response;
}

async function upsertRows(table, rows, conflict) {
  if (!rows.length) return;
  const path = `${table}?on_conflict=${encodeURIComponent(conflict)}`;
  const syncedAt = new Date().toISOString();
  await supabaseFetch(path, {
    method: "POST",
    body: rows.map(row => ({ ...row, synced_at: syncedAt })),
    prefer: "resolution=merge-duplicates,return=minimal"
  });
}

export async function listSupabaseMemberHistory(kind, memberId, { limit = 20, offset = 0, sourceType = null, status = null } = {}) {
  const table = SUPABASE_TABLES[kind];
  if (!table) throw new AppError(400, "Jenis riwayat tidak valid.", "MEMBER_HISTORY_KIND_INVALID");
  if (!isSupabaseMemberHistorySyncEnabled()) throw new AppError(409, "Riwayat belum dialihkan ke Supabase.", "MEMBER_HISTORY_SYNC_DISABLED");
  if (!supabaseConfig()) throw new AppError(503, "Layanan riwayat belum siap.", "SUPABASE_HISTORY_NOT_CONFIGURED");
  const maxLimit = kind === "walletRequests" ? 300 : kind === "transactions" ? 500 : 100;
  const safeLimit = Number.isInteger(limit) ? Math.min(maxLimit, Math.max(1, limit)) : 20;
  const safeOffset = Number.isInteger(offset) ? Math.min(1000000, Math.max(0, offset)) : 0;
  const params = new URLSearchParams({
    select: "*",
    member_id: `eq.${memberId}`,
    order: table.order,
    limit: String(safeLimit),
    offset: String(safeOffset)
  });
  if (kind === "betting" && ["SPORTSBOOK_V2", "LEGACY_BET_ORDER"].includes(sourceType)) {
    params.set("source_type", `eq.${sourceType}`);
  }
  const allowedBetStatuses = ["DRAFT", "ACCEPTED", "SETTLEMENT_PENDING", "SETTLED_WON", "SETTLED_LOST", "WON", "LOST", "VOID", "CANCELLED", "PARTIAL_VOID", "PARTIAL_WIN", "PARTIAL_LOSS", "CASHED_OUT"];
  if (kind === "betting" && allowedBetStatuses.includes(String(status || "").toUpperCase())) {
    params.set("status", `eq.${String(status).toUpperCase()}`);
  }
  try {
    const response = await supabaseFetch(`${table.name}?${params.toString()}`, {
      headers: { prefer: "count=exact" }
    });
    const rows = await response.json();
    const contentRange = response.headers.get("content-range") || "";
    const totalRaw = contentRange.split("/")[1];
    const total = totalRaw && totalRaw !== "*" ? Number(totalRaw) : null;
    return { items: Array.isArray(rows) ? rows : [], limit: safeLimit, offset: safeOffset, total: Number.isFinite(total) ? total : null };
  } catch (error) {
    logger.error("Supabase member history read failed", { table: table.name, code: safeErrorCode(error) });
    throw new AppError(503, "Riwayat sementara tidak tersedia. Silakan coba lagi.", "MEMBER_HISTORY_READ_UNAVAILABLE");
  }
}

async function claimOutboxBatch() {
  return tx(async client => {
    await client.query(`
      UPDATE supabase_member_history_outbox
      SET status='DEAD', locked_at=NULL, last_error_code='MAX_ATTEMPTS'
      WHERE status='PROCESSING' AND locked_at < now() - interval '${LOCK_TIMEOUT}' AND attempts >= $1
    `, [MAX_ATTEMPTS]);
    const result = await client.query(`
      WITH candidates AS (
        SELECT id
        FROM supabase_member_history_outbox
        WHERE (
          (status='PENDING' AND available_at <= now())
          OR (status='PROCESSING' AND locked_at < now() - interval '${LOCK_TIMEOUT}' AND attempts < $2)
        )
        ORDER BY created_at, id
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE supabase_member_history_outbox o
      SET status='PROCESSING', attempts=o.attempts+1, locked_at=now()
      FROM candidates
      WHERE o.id=candidates.id
      RETURNING o.id,o.entity_type,o.entity_id,o.source_event_id,o.attempts
    `, [OUTBOX_BATCH_SIZE, MAX_ATTEMPTS]);
    return result.rows;
  });
}

async function completeOutboxItem(id) {
  await query(`
    UPDATE supabase_member_history_outbox
    SET status='COMPLETED', processed_at=now(), locked_at=NULL, last_error_code=NULL
    WHERE id=$1 AND status='PROCESSING'
  `, [id]);
}

async function retryOutboxItem(item, error) {
  const code = safeErrorCode(error);
  await query(`
    UPDATE supabase_member_history_outbox
    SET status=CASE WHEN attempts >= $2 THEN 'DEAD' ELSE 'PENDING' END,
        available_at=now() + make_interval(secs => LEAST(3600, (5 * power(2, LEAST(attempts - 1, 10)))::integer)),
        locked_at=NULL,
        last_error_code=$3
    WHERE id=$1 AND status='PROCESSING'
  `, [item.id, MAX_ATTEMPTS, code]);
  logger.warn("Supabase member history outbox item deferred", {
    outboxId: item.id, entityType: item.entity_type, attempts: item.attempts, code
  });
}

async function syncLedgerTransaction(transactionId) {
  const result = await query(`
    SELECT t.id AS ledger_transaction_id,t.transaction_type,t.reference_type,t.reference_id,t.created_at,
           a.owner_user_id AS member_id,a.currency,e.amount_signed AS member_amount_signed,
           e.balance_before,e.balance_after
    FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id
    JOIN ledger_accounts a ON a.id=e.account_id
    WHERE t.id=$1 AND a.account_type='MEMBER' AND a.owner_user_id IS NOT NULL
  `, [transactionId]);
  if (!result.rows.length) return;
  const rows = result.rows.map(row => ({
    ledger_transaction_id: row.ledger_transaction_id,
    member_id: row.member_id,
    transaction_type: row.transaction_type,
    reference_type: row.reference_type,
    reference_id: row.reference_id,
    member_amount_signed: row.member_amount_signed,
    balance_before: row.balance_before,
    balance_after: row.balance_after,
    currency: row.currency || "IDR",
    occurred_at: row.created_at,
    source_updated_at: row.created_at
  }));
  await upsertRows("member_transaction_history", rows, "ledger_transaction_id");

  const payoutRows = [];
  for (const row of result.rows) {
    const payoutClassification = classifyMemberPayout(row);
    if (!payoutClassification) continue;
    const sportsbookSettlement = payoutClassification.sourceType === "SPORTSBOOK_SETTLEMENT";
    const sportsbookManualRefund = payoutClassification.sourceType === "SPORTSBOOK_MANUAL_REFUND";
    const legacyPayout = payoutClassification.sourceType === "LEGACY_BET_PAYOUT";
    const sourceType = payoutClassification.sourceType;
    let ticketReference = null;
    if (sportsbookSettlement || sportsbookManualRefund) {
      const ticket = await query("SELECT invoice FROM sportsbook_v2_tickets WHERE id=$1", [row.reference_id]);
      ticketReference = ticket.rows[0]?.invoice || null;
    } else {
      const ticket = await query("SELECT invoice FROM bet_orders WHERE id=$1", [row.reference_id]);
      ticketReference = ticket.rows[0]?.invoice || null;
    }
    payoutRows.push({
      ledger_transaction_id: row.ledger_transaction_id,
      member_id: row.member_id,
      source_type: sourceType,
      reference_type: row.reference_type,
      reference_id: row.reference_id,
      ticket_reference: ticketReference,
      transaction_type: row.transaction_type,
      amount: row.member_amount_signed,
      currency: row.currency || "IDR",
      balance_before: row.balance_before,
      balance_after: row.balance_after,
      occurred_at: row.created_at,
      source_updated_at: row.created_at
    });
  }
  await upsertRows("member_payout_history", payoutRows, "ledger_transaction_id");
}

async function syncSportsbookTicket(ticketId) {
  const result = await query(`
    SELECT t.id,t.invoice,t.member_id,t.stake,t.total_odds::text AS total_odds,
           t.potential_payout,t.status,t.accepted_at,t.settled_at,
           COALESCE((
             SELECT SUM(e.amount_signed)
             FROM ledger_transactions lt
             JOIN ledger_entries e ON e.transaction_id=lt.id
             JOIN ledger_accounts a ON a.id=e.account_id
             WHERE lt.reference_id=t.id::text
               AND a.account_type='MEMBER' AND a.owner_user_id=t.member_id
               AND e.amount_signed > 0
               AND (
                 (lt.reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND lt.transaction_type=ANY($2::text[]))
                 OR (lt.reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND lt.transaction_type='SPORTSBOOK_BET_MANUAL_VOID_REFUND')
               )
           ),0)::bigint AS actual_payout,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'eventId',l.provider_event_id,'home',e.home_name,'away',e.away_name,
               'scheduledAt',e.scheduled_at,'market',l.provider_market_name,
               'bookmaker',l.provider_book_name,'selection',l.provider_outcome_name,
               'outcomeType',l.provider_outcome_type,'lineValue',l.line_value,
               'periodCode',l.period_code,'acceptedOdds',l.accepted_odds::text,
               'resultStatus',l.result_status
             ) ORDER BY l.leg_no)
             FROM sportsbook_v2_ticket_legs l
             LEFT JOIN sportsbook_v2_events e ON e.provider_event_id=l.provider_event_id
             WHERE l.ticket_id=t.id
           ),'[]'::jsonb) AS legs,
           COALESCE(t.settled_at,t.accepted_at) AS source_updated_at
    FROM sportsbook_v2_tickets t
    WHERE t.id=$1
  `, [ticketId, SPORTSBOOK_PAYOUT_TYPES]);
  if (!result.rows[0]) return;
  const row = result.rows[0];
  await upsertRows("member_betting_history", [{
    source_type: "SPORTSBOOK_V2",
    source_id: row.id,
    member_id: row.member_id,
    ticket_reference: row.invoice,
    stake_amount: row.stake,
    total_odds: row.total_odds,
    potential_payout: row.potential_payout,
    actual_payout: row.actual_payout,
    status: row.status,
    accepted_at: row.accepted_at,
    settled_at: row.settled_at,
    legs: row.legs,
    source_updated_at: row.source_updated_at
  }], "source_type,source_id");
}

async function syncLegacyBetOrder(orderId) {
  const result = await query(`
    SELECT o.id,o.invoice,o.member_id,o.market_id,o.market_name,m.slug AS market_slug,
           o.period,o.game_name,o.result_value,o.balance_before,o.balance_after,o.cancellable_until,
           o.total_stake,o.status,
           COALESCE(o.placed_at,o.created_at) AS accepted_at,o.settled_at,
           COALESCE((
             SELECT SUM(e.amount_signed)
             FROM ledger_transactions lt
             JOIN ledger_entries e ON e.transaction_id=lt.id
             JOIN ledger_accounts a ON a.id=e.account_id
             WHERE lt.reference_type='BET_ORDER' AND lt.reference_id=o.id::text
               AND lt.transaction_type=ANY($2::text[])
               AND a.account_type='MEMBER' AND a.owner_user_id=o.member_id
               AND e.amount_signed > 0
           ),0)::bigint AS actual_payout,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'lineNo',i.line_no,'betType',i.bet_type,'gameCode',i.game_code,
               'selection',COALESCE(i.selection_value,i.number_value),
               'amount',i.amount,'discountPercent',i.discount_percent,
               'stakeAfterDiscount',i.stake_after_discount,'payoutMultiplier',i.payout_multiplier,
               'payoutAmount',i.payout_amount,'resultMatch',i.result_match
             ) ORDER BY i.line_no)
             FROM bet_items i WHERE i.order_id=o.id
           ),'[]'::jsonb) AS legs,
           COALESCE(o.updated_at,o.settled_at,o.created_at) AS source_updated_at
    FROM bet_orders o
    LEFT JOIN markets m ON m.id=o.market_id
    WHERE o.id=$1 AND o.wallet_mode='CASH'
  `, [orderId, LEGACY_PAYOUT_TYPES]);
  if (!result.rows[0]) return;
  const row = result.rows[0];
  await upsertRows("member_betting_history", [{
    source_type: "LEGACY_BET_ORDER",
    source_id: row.id,
    member_id: row.member_id,
    ticket_reference: row.invoice,
    stake_amount: row.total_stake,
    total_odds: null,
    potential_payout: 0,
    actual_payout: row.actual_payout,
    status: row.status,
    accepted_at: row.accepted_at,
    settled_at: row.settled_at,
    legs: row.legs,
    details: {
      marketId: row.market_id,
      marketName: row.market_name,
      marketSlug: row.market_slug,
      period: row.period,
      gameName: row.game_name,
      resultValue: row.result_value,
      balanceBefore: row.balance_before,
      balanceAfter: row.balance_after,
      cancellableUntil: row.cancellable_until
    },
    source_updated_at: row.source_updated_at
  }], "source_type,source_id");
}

async function syncWalletRequest(walletRequestId) {
  const result = await query(`
    SELECT w.id,w.member_id,w.request_type,w.amount,w.currency,w.note,w.status,w.funds_state,
           w.rejection_reason,w.reference_number,w.provider_code,w.provider_reference,w.provider_status,
           w.created_at,w.reviewed_at,w.held_at,w.settled_at,w.released_at,w.reversed_at,w.payout_processed_at,
           CASE WHEN w.payment_snapshot IS NULL THEN NULL ELSE jsonb_build_object(
             'id',w.payment_snapshot->>'id','code',w.payment_snapshot->>'code',
             'methodType',w.payment_snapshot->>'methodType','name',w.payment_snapshot->>'name',
             'providerName',w.payment_snapshot->>'providerName','accountName',w.payment_snapshot->>'accountName',
             'accountNumber',w.payment_snapshot->>'accountNumber','currency',w.payment_snapshot->>'currency',
             'integrationMode',w.payment_snapshot->>'integrationMode','providerCode',w.payment_snapshot->>'providerCode'
           ) END AS payment_method,
           CASE WHEN w.payout_snapshot IS NULL THEN NULL ELSE jsonb_build_object(
             'bankName',w.payout_snapshot->>'bankName',
             'accountName',w.payout_snapshot->>'accountName',
             'accountNumber',CASE
               WHEN NULLIF(w.payout_snapshot->>'accountNumber','') IS NULL THEN NULL
               WHEN length(w.payout_snapshot->>'accountNumber') <= 4 THEN w.payout_snapshot->>'accountNumber'
               ELSE repeat('*',length(w.payout_snapshot->>'accountNumber')-4) || right(w.payout_snapshot->>'accountNumber',4)
             END
           ) END AS payout_snapshot_safe,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'eventType',m.event_type,'amount',m.amount,'currency',m.currency,'createdAt',m.created_at
             ) ORDER BY m.created_at,m.id)
             FROM money_transaction_events m
             WHERE m.wallet_request_id=w.id AND m.member_id=w.member_id
           ),'[]'::jsonb) AS events,
           COALESCE(w.updated_at,w.settled_at,w.reviewed_at,w.created_at) AS source_updated_at
    FROM wallet_requests w
    WHERE w.id=$1
  `, [walletRequestId]);
  if (!result.rows[0]) return;
  const row = result.rows[0];
  await upsertRows("member_wallet_request_history", [{
    wallet_request_id: row.id,
    member_id: row.member_id,
    request_type: row.request_type,
    amount: row.amount,
    currency: row.currency || "IDR",
    note: row.note,
    status: row.status,
    funds_state: row.funds_state,
    rejection_reason: row.rejection_reason,
    reference_number: row.reference_number,
    payment_method: row.payment_method,
    payout_snapshot: row.payout_snapshot_safe,
    provider_code: row.provider_code,
    provider_reference: row.provider_reference,
    provider_status: row.provider_status,
    created_at: row.created_at,
    reviewed_at: row.reviewed_at,
    held_at: row.held_at,
    settled_at: row.settled_at,
    released_at: row.released_at,
    reversed_at: row.reversed_at,
    payout_processed_at: row.payout_processed_at,
    events: row.events,
    source_updated_at: row.source_updated_at
  }], "wallet_request_id");
}

async function processOutboxItem(item) {
  switch (item.entity_type) {
    case "SPORTSBOOK_TICKET":
      await syncSportsbookTicket(item.entity_id);
      break;
    case "SPORTSBOOK_SETTLEMENT_REVISION": {
      const revision = await query(
        "SELECT ledger_transaction_id FROM sportsbook_v2_settlement_revisions WHERE id=$1",
        [item.source_event_id]
      );
      await syncSportsbookTicket(item.entity_id);
      if (revision.rows[0]?.ledger_transaction_id) {
        await syncLedgerTransaction(revision.rows[0].ledger_transaction_id);
      }
      break;
    }
    case "LEDGER_TRANSACTION":
      await syncLedgerTransaction(item.entity_id);
      break;
    case "WALLET_REQUEST":
      await syncWalletRequest(item.entity_id);
      break;
    case "LEGACY_BET_ORDER":
      await syncLegacyBetOrder(item.entity_id);
      break;
    default:
      throw Object.assign(new Error("Unknown outbox entity"), { code: "OUTBOX_ENTITY_UNKNOWN" });
  }
}

let workerTimer = null;
let workerBusy = false;

async function runOutboxCycle() {
  if (workerBusy || !isSupabaseMemberHistorySyncEnabled() || !supabaseConfig()) return;
  workerBusy = true;
  try {
    const items = await claimOutboxBatch();
    for (const item of items) {
      try {
        await processOutboxItem(item);
        await completeOutboxItem(item.id);
      } catch (error) {
        await retryOutboxItem(item, error);
      }
    }
  } catch (error) {
    logger.error("Supabase member history worker cycle failed", { code: safeErrorCode(error) });
  } finally {
    workerBusy = false;
  }
}

export function startSupabaseMemberHistorySyncWorker() {
  if (!isSupabaseMemberHistorySyncEnabled()) {
    logger.info("Supabase member history sync worker disabled");
    return () => {};
  }
  if (!supabaseConfig()) {
    logger.error("Supabase member history sync worker not started: configuration invalid", { code: "SUPABASE_CONFIG_INVALID" });
    return () => {};
  }
  if (workerTimer) clearInterval(workerTimer);
  void runOutboxCycle();
  workerTimer = setInterval(() => { void runOutboxCycle(); }, POLL_INTERVAL_MS);
  workerTimer.unref?.();
  logger.info("Supabase member history sync worker started", { intervalMs: POLL_INTERVAL_MS, batchSize: OUTBOX_BATCH_SIZE });
  return () => {
    if (workerTimer) clearInterval(workerTimer);
    workerTimer = null;
  };
}

export const __supabaseMemberHistory = {
  SPORTSBOOK_PAYOUT_TYPES,
  LEGACY_PAYOUT_TYPES,
  safeErrorCode,
  classifyMemberPayout,
  supabaseConfig
};
