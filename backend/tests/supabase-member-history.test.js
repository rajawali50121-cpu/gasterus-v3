import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  classifyMemberPayout,
  isSupabaseMemberHistorySyncEnabled,
  isSupabaseMemberHistoryReadsEnabled,
  __supabaseMemberHistory
} from "../src/supabase-member-history.js";

test("member payout projection only accepts positive ledger credits with exact source contracts", () => {
  assert.deepEqual(classifyMemberPayout({
    member_amount_signed: 12500,
    transaction_type: "SPORTSBOOK_BET_PAYOUT",
    reference_type: "SPORTSBOOK_TICKET_SETTLEMENT"
  }), { sourceType: "SPORTSBOOK_SETTLEMENT" });

  assert.deepEqual(classifyMemberPayout({
    member_amount_signed: 10000,
    transaction_type: "SPORTSBOOK_BET_MANUAL_VOID_REFUND",
    reference_type: "SPORTSBOOK_TICKET_MANUAL_VOID_REFUND"
  }), { sourceType: "SPORTSBOOK_MANUAL_REFUND" });

  assert.deepEqual(classifyMemberPayout({
    member_amount_signed: 50000,
    transaction_type: "BET_PAYOUT",
    reference_type: "BET_ORDER"
  }), { sourceType: "LEGACY_BET_PAYOUT" });
});

test("potential payout, debits, losses and unverified transaction types are never recorded as paid", () => {
  for (const row of [
    { member_amount_signed: 0, transaction_type: "SPORTSBOOK_BET_PAYOUT", reference_type: "SPORTSBOOK_TICKET_SETTLEMENT" },
    { member_amount_signed: -10000, transaction_type: "SPORTSBOOK_BET_PAYOUT", reference_type: "SPORTSBOOK_TICKET_SETTLEMENT" },
    { member_amount_signed: 10000, transaction_type: "SPORTSBOOK_BET_LOST", reference_type: "SPORTSBOOK_TICKET_SETTLEMENT" },
    { member_amount_signed: 10000, transaction_type: "SPORTSBOOK_BET_PAYOUT", reference_type: "OTHER_REFERENCE" },
    { member_amount_signed: 10000, transaction_type: "POTENTIAL_PAYOUT", reference_type: "SPORTSBOOK_TICKET_SETTLEMENT" }
  ]) {
    assert.equal(classifyMemberPayout(row), null);
  }
});

test("legacy payout classification is restricted to confirmed ledger source types", () => {
  assert.equal(classifyMemberPayout({
    member_amount_signed: 9000,
    transaction_type: "BET_VOID_REFUND",
    reference_type: "BET_ORDER"
  }).sourceType, "LEGACY_BET_PAYOUT");
  assert.equal(classifyMemberPayout({
    member_amount_signed: 9000,
    transaction_type: "BET_STAKE_SETTLED",
    reference_type: "BET_ORDER"
  }), null);
});

test("Supabase history sync is disabled unless the explicit feature flag is true", () => {
  const previous = process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
  try {
    delete process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
    assert.equal(isSupabaseMemberHistorySyncEnabled(), false);
    process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = "false";
    assert.equal(isSupabaseMemberHistorySyncEnabled(), false);
    process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = "true";
    assert.equal(isSupabaseMemberHistorySyncEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
    else process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = previous;
  }
});


test("Supabase primary mode disables redundant member-history REST projection and reads", () => {
  const previousProvider = process.env.DATABASE_PROVIDER;
  const previousSync = process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
  const previousReads = process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED;
  try {
    process.env.DATABASE_PROVIDER = "supabase";
    process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = "true";
    process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED = "true";
    assert.equal(isSupabaseMemberHistorySyncEnabled(), false);
    assert.equal(isSupabaseMemberHistoryReadsEnabled(), false);
  } finally {
    if (previousProvider === undefined) delete process.env.DATABASE_PROVIDER;
    else process.env.DATABASE_PROVIDER = previousProvider;
    if (previousSync === undefined) delete process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
    else process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = previousSync;
    if (previousReads === undefined) delete process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED;
    else process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED = previousReads;
  }
});

test("Supabase configuration rejects non-HTTPS public endpoints and missing credentials", () => {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.SUPABASE_URL = "http://supabase.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only-placeholder";
    assert.equal(__supabaseMemberHistory.supabaseConfig(), null);
    process.env.SUPABASE_URL = "https://gasterus.supabase.co";
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(__supabaseMemberHistory.supabaseConfig(), null);
  } finally {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  }
});

test("outbox migration defers ledger dispatch until transaction entries exist and enqueues source changes", async () => {
  const migration = await readFile(new URL("../migrations/054_supabase_member_history_outbox.sql", import.meta.url), "utf8");
  assert.match(migration, /DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /AFTER INSERT OR UPDATE ON sportsbook_v2_tickets/);
  assert.match(migration, /AFTER INSERT OR UPDATE ON wallet_requests/);
  assert.match(migration, /AFTER INSERT ON money_transaction_events/);
  assert.match(migration, /AFTER INSERT OR UPDATE ON bet_orders/);
  const worker = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(worker, /FOR UPDATE SKIP LOCKED/);
  assert.match(worker, /MAX_ATTEMPTS = 12/);
  assert.match(worker, /power\(2,/);
});

test("projection upserts refresh synced_at instead of leaving an old timestamp", async () => {
  const worker = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(worker, /body: rows\.map\(row => \(\{ \.\.\.row, synced_at: syncedAt \}\)\)/);
});

test("member reads are server-scoped to the verified GASTERUS session", async () => {
  const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  assert.match(app, /const member=await memberSession\(req\)/);
  assert.match(app, /listSupabaseMemberHistory\('betting',member\.userId/);
  assert.match(app, /listSupabaseMemberHistory\('walletRequests',member\.userId/);
  assert.match(app, /listSupabaseMemberHistory\('transactions',member\.userId/);
});

test("member sportsbook history displays only actual ledger credits, including refund states", async () => {
  const page = await readFile(new URL("../../frontend/bet-history.html", import.meta.url), "utf8");
  const start = page.indexOf("function payoutCell(bet)");
  const end = page.indexOf("function statusBadge", start);
  assert.ok(start >= 0 && end > start);
  const payoutCell = page.slice(start, end);
  assert.doesNotMatch(payoutCell, /statusGroup\(bet\?\.status\)\s*!==\s*'WON'/);
  assert.match(payoutCell, /value\s*<=\s*0/);
});

test("member history reads remain on Railway until the separate read flag is enabled", () => {
  const previousSync = process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
  const previousReads = process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED;
  try {
    process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = "true";
    delete process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED;
    assert.equal(isSupabaseMemberHistorySyncEnabled(), true);
    assert.equal(isSupabaseMemberHistoryReadsEnabled(), false);
    process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED = "true";
    assert.equal(isSupabaseMemberHistoryReadsEnabled(), true);
  } finally {
    if (previousSync === undefined) delete process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED;
    else process.env.SUPABASE_MEMBER_HISTORY_SYNC_ENABLED = previousSync;
    if (previousReads === undefined) delete process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED;
    else process.env.SUPABASE_MEMBER_HISTORY_READS_ENABLED = previousReads;
  }
});

test("wallet projection excludes raw proof images and masks a member payout account number", async () => {
  const worker = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(worker, /payout_snapshot_safe/);
  assert.match(worker, /repeat\('\*',length\(w\.payout_snapshot->>'accountNumber'\)-4\)/);
  assert.doesNotMatch(worker, /w\.proof_image/);
});

test("outbox source event identities are unique and every trigger uses conflict-safe enqueue", async () => {
  const migration = await readFile(new URL("../migrations/054_supabase_member_history_outbox.sql", import.meta.url), "utf8");
  assert.match(migration, /source_event_id TEXT NOT NULL/);
  assert.match(migration, /UNIQUE\(entity_type, entity_id, source_event_id\)/);
  assert.match(migration, /txid_current\(\)::text/);
  assert.match(migration, /ON CONFLICT \(entity_type, entity_id, source_event_id\) DO NOTHING/);
});

test("wallet projection preserves member-facing notes and payment details but never raw proof images", async () => {
  const worker = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(worker, /w\.payment_snapshot->>'name'/);
  assert.match(worker, /w\.payout_snapshot->>'bankName'/);
  assert.match(worker, /provider_reference/);
  assert.match(worker, /rejection_reason/);
  assert.doesNotMatch(worker, /w\.proof_image/);
});
