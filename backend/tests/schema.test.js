import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const read=path=>readFile(new URL(path,import.meta.url),"utf8");

const platform=await read("../migrations/001_platform.sql");
const sportsbook=await read("../migrations/042_sportsbook_v2_core.sql");
const timestamps=await read("../migrations/043_sportsbook_v2_provider_timestamps.sql");
const settlement=await read("../migrations/044_sportsbook_v2_market_results_settlement.sql");
const betAcceptance=await read("../migrations/046_sportsbook_v2_bet_acceptance.sql");
const correctionReview=await read("../migrations/047_sportsbook_v2_result_correction_review.sql");
const regulation=await read("../migrations/050_sportsbook_v2_regulation_time_results.sql");
const lineSettlement=await read("../migrations/052_sportsbook_v2_asian_handicap_totals_settlement.sql");
const reviewRestore=await read("../migrations/061_sportsbook_v2_restore_result_correction_review.sql");
const eventReview=await read("../migrations/062_sportsbook_v2_event_scoped_result_review.sql");
const regularMapping=await read("../migrations/059_sportsbook_regular_v1_ht_1x2_mapping.sql");
const memberExperience=await read("../migrations/003_member_experience.sql");
const lottery=await read("../migrations/004_lottery_enterprise.sql");
const backoffice=await read("../migrations/005_enterprise_backoffice.sql");
const operations=await read("../migrations/006_enterprise_operations.sql");
const money=await read("../migrations/007_money_integrity.sql");
const ledgerAppendOnly=await read("../migrations/074_ledger_append_only_truncate_guard.sql");
const betting=await read("../src/sportsbook-next/betting-service.js");
const internal=await read("../src/sportsbook-next/internal-market-service.js");
const model=await read("../src/sportsbook-next/internal-model-worker.js");
const supervisor=await read("../src/sportsbook-next/worker-supervisor.js");
const settlementService=await read("../src/sportsbook-next/settlement-service.js");
const verifier=await read("../migrations/verify-sportsbook-v2-go-live.js");

test("platform schema preserves PostgreSQL ledger and approval controls",()=>{
  for(const token of ["ledger_accounts","ledger_transactions","ledger_entries","approval_requests","approved_by <> requested_by","prevent_audit_mutation"])assert.ok(platform.includes(token),token);
});
test("member and admin services remain isolated",async()=>{
  const member=await read("../../deploy/member-server.js");
  const admin=await read("../../admin/server.js");
  assert.ok(member.includes("hiddenManagementPath"));
  assert.ok(admin.includes("url.pathname.startsWith('/member/')"));
});
test("sportsbook schema separates events, markets, prices, tickets and ticket legs",()=>{
  for(const token of ["sportsbook_v2_events","sportsbook_v2_markets","sportsbook_v2_prices","sportsbook_v2_tickets","sportsbook_v2_ticket_legs","UNIQUE(member_id,idempotency_key)","UNIQUE(ticket_id,provider_event_id)"])assert.ok(sportsbook.includes(token),token);
});
test("provider source timestamps remain distinct from local receipt timestamps",()=>{
  for(const token of ["provider_generated_at","ALTER COLUMN source_updated_at DROP NOT NULL","sportsbook_v2_events","sportsbook_v2_markets"])assert.ok(timestamps.includes(token),token);
  assert.doesNotMatch(timestamps,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});
test("ticket acceptance schema stores immutable provider and internal market identity",()=>{
  for(const token of ["provider_market_name","provider_book_name","provider_outcome_name","provider_outcome_type","price_received_at","market_code","outcome_code","settlement_rule","mapping_version"])assert.ok(betAcceptance.includes(token),token);
});
test("settlement schema supports revisions and unique ledger references",()=>{
  for(const token of ["sportsbook_v2_event_result_revisions","sportsbook_v2_settlement_revisions","UNIQUE(ticket_id,revision_no)","ledger_transaction_id"])assert.ok(settlement.includes(token),token);
});
test("Asian Handicap and totals settlement persist line and period with split outcomes",()=>{
  for(const token of ["line_value","period_code","HALF_WON","HALF_LOST","PUSH"])assert.ok(lineSettlement.includes(token),token);
  assert.doesNotMatch(lineSettlement,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});
test("event-scoped result correction review remains append-only and isolated",()=>{
  for(const token of ["sportsbook_v2_result_review_events","provider_event_id","review_reason"])assert.ok(eventReview.includes(token),token);
  assert.doesNotMatch(reviewRestore,/DROP\s+TABLE|TRUNCATE|DELETE\s+FROM/i);
});
test("Regular v1 HT mapping remains explicitly pending until observed verification",()=>{
  assert.ok(regularMapping.includes("oddscomparison-regular-v1"));
  assert.ok(regularMapping.includes("PENDING"));
  assert.ok(regularMapping.includes("enabled"));
});
test("member experience schema includes durable notifications",()=>{
  for(const token of ["member_notifications","DEPOSIT_APPROVED","SPORTSBOOK_WIN","read_at"])assert.ok(memberExperience.includes(token),token);
});
test("lottery, backoffice, operations and money-integrity schemas remain present",()=>{
  for(const token of ["lottery_game_configs","lottery_selection_limits","max_payout_per_order"])assert.ok(lottery.includes(token),token);
  for(const token of ["payment_methods","content_banners","promotions","system_settings"])assert.ok(backoffice.includes(token),token);
  for(const token of ["member_compliance_profiles","responsible_play_profiles","security_events","risk_alerts","support_cases","reconciliation_runs"])assert.ok(operations.includes(token),token);
  for(const token of ["money_transaction_events","ledger_transactions_no_update","ledger_entries_no_update","WALLET_REVERSAL"])assert.ok(money.includes(token),token);
});
test("ledger append-only controls also reject TRUNCATE and revoke destructive grants",()=>{
  for(const token of [
    "ledger_entries_no_truncate",
    "ledger_transactions_no_truncate",
    "BEFORE TRUNCATE",
    "prevent_ledger_mutation",
    "REVOKE UPDATE, DELETE, TRUNCATE",
    "service_role"
  ])assert.ok(ledgerAppendOnly.includes(token),token);
});

test("active betting helpers do not call provider APIs or require provider odds readiness",()=>{
  assert.ok(betting.includes("assertNoPendingSportsbookEventReview"));
  assert.ok(betting.includes("listMemberSportsbookTickets"));
  assert.doesNotMatch(betting,/SportradarClient|oddscomparison-|PROVIDER_PRICE_REVALIDATION|ODDS_WORKER_DISABLED/);
  assert.ok(internal.includes("getInternalSportsbookReadiness"));
  assert.ok(internal.includes("INTERNAL_ODDS_MODEL_UNHEALTHY"));
  assert.ok(internal.includes("RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT"));
});
test("internal Elo/Poisson worker owns market pricing and publishes no provider baseline requirement",()=>{
  assert.ok(model.includes("calculateSoccerFairMarkets"));
  assert.ok(model.includes("gasterus-elo-poisson-internal"));
  assert.ok(model.includes("providerBaselineRequired:false"));
  assert.doesNotMatch(model,/loadOddsComparisonBaseline|oddscomparison-prematch/i);
});
test("worker supervisor launches only retained feeds and in-house services",()=>{
  assert.ok(supervisor.includes("regular-v1-worker.js"));
  assert.ok(supervisor.includes("soccer-v4-worker.js"));
  assert.ok(supervisor.includes("internal-model-worker.js"));
  assert.ok(supervisor.includes("settlement-worker.js"));
  assert.doesNotMatch(supervisor,/oddscomparison-prematch|sportsbook-next\/worker\.js/);
});
test("settlement remains row-locked, idempotent and ledger-backed",()=>{
  for(const token of ["FOR UPDATE OF t SKIP LOCKED","evaluateSoccerMarketLeg","calculateTicketPayout","SPORTSBOOK_HOLD","SPORTSBOOK_RISK_RESERVE","postSystemTransfer","postTransfer"])assert.ok(settlementService.includes(token),token);
});

test("go-live verifier checks internal schema without provider odds mapping prerequisites",()=>{
  for(const token of ["sportsbook_internal_markets","sportsbook_internal_selections","sportsbook_internal_exposure","sportsbook_v2_result_review_events"])assert.ok(verifier.includes(token),token);
  assert.match(verifier,/oddscomparison-regular-v1/);
  assert.doesNotMatch(verifier,/oddscomparison-prematch-v2|SPORTRADAR_ODDS_ENABLED|pendingHtMappingCount|retiredPrematch/i);
});
