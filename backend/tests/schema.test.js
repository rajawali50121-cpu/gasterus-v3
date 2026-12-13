import test from 'node:test';import assert from 'node:assert/strict';import { readFile } from 'node:fs/promises';
const schema=await readFile(new URL('../migrations/001_platform.sql',import.meta.url),'utf8');
const sportsbookSchema=await readFile(new URL('../migrations/042_sportsbook_v2_core.sql',import.meta.url),'utf8');
const sportsbookTimestampSchema=await readFile(new URL('../migrations/043_sportsbook_v2_provider_timestamps.sql',import.meta.url),'utf8');
const sportsbookSettlementSchema=await readFile(new URL('../migrations/044_sportsbook_v2_market_results_settlement.sql',import.meta.url),'utf8');
const sportsbookResultReceiptSchema=await readFile(new URL('../migrations/045_sportsbook_v2_result_receipt_times.sql',import.meta.url),'utf8');
const sportsbookBetAcceptanceSchema=await readFile(new URL('../migrations/046_sportsbook_v2_bet_acceptance.sql',import.meta.url),'utf8');
const sportsbookCorrectionReviewSchema=await readFile(new URL('../migrations/047_sportsbook_v2_result_correction_review.sql',import.meta.url),'utf8');
const sportsbookOfficialMappingCandidate=await readFile(new URL('../migrations/048_sportsbook_v2_official_1x2_mapping_candidate.sql',import.meta.url),'utf8');
const sportsbookOfficialMappingVerified=await readFile(new URL('../migrations/049_sportsbook_v2_verify_soccer_ft_1x2_mapping.sql',import.meta.url),'utf8');
const sportsbookRegulationTimeResults=await readFile(new URL('../migrations/050_sportsbook_v2_regulation_time_results.sql',import.meta.url),'utf8');
const sportsbookReviewedResultSnapshot=await readFile(new URL('../migrations/051_sportsbook_v2_reviewed_result_snapshot.sql',import.meta.url),'utf8');
const sportsbookManualReviewRetirementMigration=await readFile(new URL('../migrations/060_sportsbook_v2_remove_manual_result_review.sql',import.meta.url),'utf8');
const supabaseManualReviewRetirementMigration=await readFile(new URL('../../supabase/migrations/20261212003000_gasterus_member_betting_history_remove_review_flag.sql',import.meta.url),'utf8');
const sportsbookLineSettlementSchema=await readFile(new URL('../migrations/052_sportsbook_v2_asian_handicap_totals_settlement.sql',import.meta.url),'utf8');
const sportsbookSettlementCatalogSchema=await readFile(new URL('../migrations/053_sportsbook_v2_asian_handicap_totals_catalog.sql',import.meta.url),'utf8');
const sportsbookHtMappingSchema=await readFile(new URL('../migrations/056_sportsbook_v2_observed_soccer_ht_mappings.sql',import.meta.url),'utf8');
const sportsbookHtMarketNameReconciliation=await readFile(new URL('../migrations/057_sportsbook_v2_ht_market_name_reconciliation.sql',import.meta.url),'utf8');
const sportsbookHtRetirementMigration=await readFile(new URL('../migrations/058_sportsbook_v2_retire_oc_core_ht_candidates.sql',import.meta.url),'utf8');
const sportsbookBettingService=await readFile(new URL('../src/sportsbook-next/betting-service.js',import.meta.url),'utf8');
const sportsbookSettlementService=await readFile(new URL('../src/sportsbook-next/settlement-service.js',import.meta.url),'utf8');
const sportsbookResultsRepository=await readFile(new URL('../src/sportsbook-next/results-repository.js',import.meta.url),'utf8');
const sportsbookRepository=await readFile(new URL('../src/sportsbook-next/repository.js',import.meta.url),'utf8');
const sportsbookWorker=await readFile(new URL('../src/sportsbook-next/worker.js',import.meta.url),'utf8');
const sportsbookApp=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
const memberExperienceSchema=await readFile(new URL('../migrations/003_member_experience.sql',import.meta.url),'utf8');
const lotterySchema=await readFile(new URL('../migrations/004_lottery_enterprise.sql',import.meta.url),'utf8');
const enterpriseBackofficeSchema=await readFile(new URL('../migrations/005_enterprise_backoffice.sql',import.meta.url),'utf8');
const enterpriseOperationsSchema=await readFile(new URL('../migrations/006_enterprise_operations.sql',import.meta.url),'utf8');
const moneyIntegritySchema=await readFile(new URL('../migrations/007_money_integrity.sql',import.meta.url),'utf8');
test('schema includes PostgreSQL ledger and approval controls',()=>{for(const token of ['ledger_accounts','ledger_transactions','ledger_entries','approval_requests','approved_by <> requested_by','prevent_audit_mutation'])assert.ok(schema.includes(token),token);});
test('member and admin services remain isolated',async()=>{const member=await readFile(new URL('../../deploy/member-server.js',import.meta.url),'utf8');const admin=await readFile(new URL('../../admin/server.js',import.meta.url),'utf8');assert.ok(member.includes('hiddenManagementPath'));assert.ok(admin.includes("url.pathname.startsWith('/member/')"));});

test('new sportsbook v2 schema separates provider catalogue, prices, tickets and legs with idempotency',()=>{for(const token of ['sportsbook_v2_events','sportsbook_v2_markets','sportsbook_v2_prices','sportsbook_v2_tickets','sportsbook_v2_ticket_legs','UNIQUE(member_id,idempotency_key)','UNIQUE(ticket_id,provider_event_id)'])assert.ok(sportsbookSchema.includes(token),token);});

test('member experience schema includes durable notifications',()=>{for(const token of ['member_notifications','DEPOSIT_APPROVED','SPORTSBOOK_WIN','read_at'])assert.ok(memberExperienceSchema.includes(token),token);});


test('lottery enterprise schema includes game pricing, selection exposure and official result hierarchy',()=>{for(const token of ['lottery_game_configs','lottery_selection_limits','market_result_details','max_payout_per_order','game_code','selection_value'])assert.ok(lotterySchema.includes(token),token);});

test('enterprise backoffice schema includes payment CMS and settings controls',()=>{for(const token of ['payment_methods','content_banners','promotions','system_settings','payment_snapshot','proof_image'])assert.ok(enterpriseBackofficeSchema.includes(token),token);});


test('enterprise operations schema includes compliance responsible play risk support security and reconciliation',()=>{for(const token of ['member_compliance_profiles','kyc_reviews','responsible_play_profiles','security_events','risk_alerts','support_cases','reconciliation_runs','COMPLIANCE','ANALYST'])assert.ok(enterpriseOperationsSchema.includes(token),token);});


test('money integrity schema reserves withdrawals and makes accounting history immutable',()=>{for(const token of ['money_transaction_events','wallet_requests_member_idempotency_uq','ledger_transactions_no_update','ledger_entries_no_update','ledger_transaction_balance_commit','WALLET_REVERSAL','payment_provider_events'])assert.ok(moneyIntegritySchema.includes(token),token);});

test('sportsbook source timestamps remain distinct from ingestion time without destructive migration',()=>{for(const token of ['provider_generated_at','ALTER COLUMN source_updated_at DROP NOT NULL','sportsbook_v2_events','sportsbook_v2_markets'])assert.ok(sportsbookTimestampSchema.includes(token),token);assert.doesNotMatch(sportsbookTimestampSchema,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);});

test('sportsbook market mapping, result and settlement revisions are additive and auditable',()=>{for(const token of ['sportsbook_v2_market_catalog','sportsbook_v2_provider_market_mappings','sportsbook_v2_event_result_revisions','sportsbook_v2_settlement_revisions','UNIQUE(ticket_id,revision_no)','ledger_transaction_id'])assert.ok(sportsbookSettlementSchema.includes(token),token);assert.doesNotMatch(sportsbookSettlementSchema,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);});

test('sportsbook bet acceptance separates receipt time, change-log verification and immutable settlement mapping',()=>{
  for(const token of ['received_at','change_log_verified_at','provider_market_name','provider_book_name','provider_outcome_name','provider_outcome_type','price_received_at','market_code','outcome_code','settlement_rule','mapping_version','ALTER COLUMN source_updated_at DROP NOT NULL']) assert.ok(sportsbookBetAcceptanceSchema.includes(token),token);
  assert.doesNotMatch(sportsbookBetAcceptanceSchema,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('sportsbook ticket acceptance supports Sportradar Trial and keeps ledger safeguards without internal schedule or Change Log timestamp gates',()=>{
  for(const token of ['SPORTRADAR_ACCESS_LEVEL','SPORTRADAR_ACCESS_LEVEL_UNSUPPORTED','SOCCER_ACCESS_LEVEL_UNSUPPORTED','postTransfer','SPORTSBOOK_HOLD','SPORTSBOOK_RISK_RESERVE','enforceResponsiblePlay','requestFingerprint','NO_VERIFIED_MARKET_MAPPINGS','listMemberSportsbookTickets']) assert.ok(sportsbookBettingService.includes(token),token);
  assert.ok(!sportsbookBettingService.includes('PRODUCTION_ENTITLEMENT_REQUIRED'));
  for(const token of ['CHANGE_LOG_WINDOW_STALE','change_log_verified_at','NO_FRESH_DAILY_SCHEDULES','SPORTSBOOK_SCHEDULE_NOT_VERIFIED','SCHEDULE_MAX_AGE_MINUTES']) assert.ok(!sportsbookBettingService.includes(token),token);
  assert.ok(sportsbookBettingService.includes('SUPPORTED_SETTLEMENT_CONTRACTS'));
  assert.ok(sportsbookBettingService.includes('SPORTSBOOK_SETTLEMENT_RULE_UNSUPPORTED'));
  assert.ok(sportsbookWorker.includes('getAllDailySportEventMarkets'));
  assert.ok(!sportsbookWorker.includes('runChangeLogCycle'));
});

test('sportsbook acceptance cannot start before settlement is explicitly enabled',()=>{
  assert.ok(sportsbookBettingService.includes('SPORTSBOOK_SETTLEMENT_ENABLED'));
  assert.ok(sportsbookBettingService.includes('SETTLEMENT_ENGINE_DISABLED'));
});

test('sportsbook settlement uses confirmed results, SKIP LOCKED and the existing double-entry ledger',()=>{
  for(const token of ['FOR UPDATE OF t SKIP LOCKED','evaluateSoccerMarketLeg','calculateTicketPayout','SPORTSBOOK_HOLD','SPORTSBOOK_RISK_RESERVE','PAYOUT_RESERVE_RELEASE','postSystemTransfer','postTransfer','SPORTSBOOK_TICKET_SETTLED']) assert.ok(sportsbookSettlementService.includes(token),token);
  assert.ok(sportsbookBetAcceptanceSchema.includes('settlement_ledger_transaction_id'));
});

test('sportsbook Odds Comparison ingestion uses one active bulk market pipeline',()=>{
  assert.ok(sportsbookWorker.includes('client.getAllDailySportEventMarkets'));
  assert.ok(sportsbookWorker.includes('normalizeDailySportEventMarkets'));
  assert.ok(sportsbookWorker.includes('persistSportsbookSnapshot'));
  assert.ok(!sportsbookWorker.includes('client.getDailySchedules'));
  assert.ok(!sportsbookWorker.includes('normalizeDailySchedule'));
  assert.ok(!sportsbookWorker.includes('SCHEDULE_CURSOR_PREFIX'));
  assert.ok(!sportsbookRepository.includes('persistSportsbookSchedules'));
});

test('sportsbook Asian Handicap and Totals settlement migration stores immutable lines and half results',()=>{
  for(const token of ['ADD COLUMN IF NOT EXISTS line_value TEXT','ADD COLUMN IF NOT EXISTS period_code TEXT',
    "'HALF_WON'","'HALF_LOST'","'PUSH'"]) assert.ok(sportsbookLineSettlementSchema.includes(token),token);
  assert.doesNotMatch(sportsbookLineSettlementSchema,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
  const verifier = readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8');
  return verifier.then(content => {
    assert.ok(content.includes("052_sportsbook_v2_asian_handicap_totals_settlement.sql"));
    assert.ok(content.includes("('sportsbook_v2_ticket_legs','line_value')"));
    assert.ok(content.includes("('sportsbook_v2_ticket_legs','period_code')"));
  });
});

test('sportsbook Asian Handicap and Totals settlement catalog is registered but never guessed/enabled',()=>{
  for(const token of ["'SOCCER_ASIAN_HANDICAP_2WAY'","'SOCCER_TOTALS_2WAY'","'sr:sport:1'","settlement_rule <> market_code","FALSE"]) {
    assert.ok(sportsbookSettlementCatalogSchema.includes(token),token);
  }
  assert.doesNotMatch(sportsbookSettlementCatalogSchema,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
  return readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8').then(content => {
    assert.ok(content.includes("053_sportsbook_v2_asian_handicap_totals_catalog.sql"));
    assert.ok(content.includes("SOCCER_ASIAN_HANDICAP_2WAY"));
    assert.ok(content.includes("SOCCER_TOTALS_2WAY"));
  });
});

test('manual sportsbook result-review schema is retired while legacy migrations remain immutable',()=>{
  for(const token of ['review_required','review_reason','review_detected_at','reviewed_at','reviewed_by','review_note']) {
    assert.ok(sportsbookCorrectionReviewSchema.includes(token),token);
  }
  assert.ok(sportsbookReviewedResultSnapshot.includes('reviewed_result_snapshot'));
  for(const token of [
    'DROP INDEX IF EXISTS sportsbook_v2_ticket_review_queue_idx',
    'DROP COLUMN IF EXISTS review_required',
    'DROP COLUMN IF EXISTS review_reason',
    'DROP COLUMN IF EXISTS review_detected_at',
    'DROP COLUMN IF EXISTS reviewed_at',
    'DROP COLUMN IF EXISTS reviewed_by',
    'DROP COLUMN IF EXISTS review_note',
    'DROP COLUMN IF EXISTS reviewed_result_snapshot'
  ]) assert.ok(sportsbookManualReviewRetirementMigration.includes(token),token);
  assert.doesNotMatch(sportsbookManualReviewRetirementMigration,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('member read model no longer stores the retired sportsbook result-review flag',()=>{
  assert.ok(supabaseManualReviewRetirementMigration.includes('ALTER TABLE public.member_betting_history'));
  assert.ok(supabaseManualReviewRetirementMigration.includes('DROP COLUMN IF EXISTS review_required'));
  assert.doesNotMatch(supabaseManualReviewRetirementMigration,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('sportsbook result corrections are persisted, exposed to OWNER and scoped to affected events',()=>{
  for(const token of [
    'buildSoccerResultSnapshot','hasSettledSoccerResultChanged',
    'detectSettledResultCorrections','review_required=TRUE',
    'PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',
    'acknowledgeSportsbookResultCorrection','listSportsbookResultCorrectionReviews',
    'ownerVoidRefundPostponedSportsbookTicket'
  ]) assert.ok(sportsbookSettlementService.includes(token),token);
  for(const token of ['flagSettledResultCorrectionForEvent','flagOpenEventReviewForEvent','review_required=TRUE']) {
    assert.ok(sportsbookResultsRepository.includes(token),token);
  }
  for(const token of ['/result-reviews','ownerVoidRefundPostponedSportsbookTicket','acknowledgeSportsbookResultCorrection']) {
    assert.ok(sportsbookApp.includes(token),token);
  }
  for(const token of [
    'SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE','SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING',
    'assertNoPendingSportsbookEventReview','sportsbook_v2_result_review_events',
    'pendingResultCorrectionReviews'
  ]) {
    assert.ok(sportsbookBettingService.includes(token),token);
  }
  assert.ok(sportsbookBettingService.includes('A review elsewhere'));
  assert.ok(sportsbookBettingService.includes('must not disable healthy fixtures'));
});

test('official Soccer FT 1X2 mapping is seeded only as pending and disabled pending live payload review',()=>{
  for(const token of ['sr:market:1','1x2','SOCCER_1X2_3WAY','PENDING','FALSE','requires_live_payload_review']) assert.ok(sportsbookOfficialMappingCandidate.includes(token),token);
  assert.ok(sportsbookOfficialMappingCandidate.includes('ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)'));
  assert.doesNotMatch(sportsbookOfficialMappingCandidate,/mapping_status\\s*,\\s*enabled[\\s\\S]{0,200}'VERIFIED'\\s*,\\s*TRUE/i);
});

test('official Soccer FT 1X2 mapping promotion uses observed production payload and canonical uppercase outcomes',()=>{
  for(const token of ['production_trial_payload','sr:sport:1','sr:market:1','1x2','observed_live','observed_outcome_types','VERIFIED','TRUE']) assert.ok(sportsbookOfficialMappingVerified.includes(token),token);
  assert.ok(sportsbookOfficialMappingVerified.includes('{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'));
  assert.ok(sportsbookOfficialMappingVerified.includes("mapping_status='PENDING'"));
  assert.ok(sportsbookOfficialMappingVerified.includes("RAISE EXCEPTION 'Official Soccer FT 1X2 mapping promotion failed validation'"));
});

test('sportsbook regulation-time migration invalidates legacy total-score-only results',async()=>{
  assert.ok(sportsbookRegulationTimeResults.includes("verified = FALSE"));
  assert.ok(sportsbookRegulationTimeResults.includes("legacy_result_score_period_unverified"));
  assert.ok(sportsbookRegulationTimeResults.includes("received_at = now()"));
  const verifier = await readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8');
  assert.ok(verifier.includes("score_period"));
  assert.ok(verifier.includes("NORMAL_TIME"));
  assert.ok(verifier.includes("Verified Soccer results must carry the NORMAL_TIME score-period marker"));
  assert.doesNotMatch(sportsbookRegulationTimeResults,/\bDROP\s+TABLE\b|\bTRUNCATE\b/i);
});

test('legacy reviewed-result snapshot migration is retired by migration 060',()=>{
  assert.ok(sportsbookReviewedResultSnapshot.includes("ADD COLUMN IF NOT EXISTS reviewed_result_snapshot"));
  assert.ok(sportsbookManualReviewRetirementMigration.includes("DROP COLUMN IF EXISTS reviewed_result_snapshot"));
  assert.doesNotMatch(sportsbookManualReviewRetirementMigration,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('migration 061 restores append-only result correction review without deleting financial history',async()=>{
  const migration = await readFile(new URL('../migrations/061_sportsbook_v2_restore_result_correction_review.sql',import.meta.url),'utf8');
  const verifier = await readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8');
  for(const token of ['review_required','review_reason','review_detected_at','reviewed_at','reviewed_by','review_note','reviewed_result_snapshot','sportsbook_v2_ticket_review_queue_idx']) {
    assert.ok(migration.includes(token),token);
    assert.ok(verifier.includes(token),token);
  }
  assert.ok(verifier.includes('"061_sportsbook_v2_restore_result_correction_review.sql"'));
  assert.doesNotMatch(migration,/\bDROP\s+(?:TABLE|COLUMN|INDEX)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('migration 062 adds event-scoped review blocking without destructive schema changes',async()=>{
  const migration = await readFile(new URL('../migrations/062_sportsbook_v2_event_scoped_result_review.sql',import.meta.url),'utf8');
  const verifier = await readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8');
  for(const token of [
    'sportsbook_v2_result_review_events','ticket_id','provider_event_id',
    'review_reason','review_detected_at','sportsbook_v2_result_review_events_event_idx'
  ]) {
    assert.ok(migration.includes(token),token);
    assert.ok(verifier.includes(token),token);
  }
  assert.ok(verifier.includes('"062_sportsbook_v2_event_scoped_result_review.sql"'));
  assert.match(migration,/ON DELETE CASCADE/i);
  assert.doesNotMatch(migration,/\bDROP\s+(?:TABLE|COLUMN|INDEX)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test('sportsbook migration backfills receipt timestamps from local receipt evidence, never provider source time',()=>{
  assert.ok(sportsbookResultReceiptSchema.includes('MAX(revision.received_at)'));
  assert.ok(sportsbookResultReceiptSchema.includes('source_updated_at is provider time'));
  assert.doesNotMatch(sportsbookResultReceiptSchema,/SET\s+received_at\s*=\s*source_updated_at/i);
  assert.ok(sportsbookBetAcceptanceSchema.includes('SET received_at = m.snapshot_at'));
  assert.ok(sportsbookBetAcceptanceSchema.includes('SET price_received_at = created_at'));
  assert.doesNotMatch(sportsbookBetAcceptanceSchema,/COALESCE\(p\.source_updated_at/i);
  assert.doesNotMatch(sportsbookBetAcceptanceSchema,/COALESCE\(source_updated_at,\s*created_at/i);
});

test('sportsbook result persistence allows optional provider time and records receipt time separately',()=>{
  assert.ok(sportsbookSettlementSchema.includes('sportsbook_v2_result_revisions_source_version_uq'));
  assert.ok(sportsbookResultReceiptSchema.includes('ADD COLUMN IF NOT EXISTS received_at'));
  assert.ok(sportsbookResultReceiptSchema.includes('ALTER COLUMN source_updated_at DROP NOT NULL'));
  assert.ok(sportsbookResultReceiptSchema.includes('sportsbook_v2_result_revisions_receipt_version_uq'));
  assert.ok(sportsbookResultsRepository.includes('ON CONFLICT (provider_event_id,result_source,provider_generated_at)'));
  assert.ok(sportsbookResultsRepository.includes('received_at=excluded.received_at'));
  assert.ok(sportsbookResultsRepository.includes('SELECT now() AS received_at'));
  assert.doesNotMatch(sportsbookResultsRepository,/new Date\\(\\)/);
  assert.ok(sportsbookResultsRepository.includes('ON CONFLICT (provider_event_id,result_source,received_at)'));
  assert.doesNotMatch(sportsbookResultsRepository,/if \\(!result\\?\\.providerGeneratedAt\\) continue;/);
});

test('Soccer HT mapping candidates stay disabled until complete production odds are observed',()=>{
  for(const token of [
    "'sr:market:60'","'1st half 1x2'","'sr:market:66'","'1st half handicap'",
    "'sr:market:68'","'1st half total'","'PENDING'","'observed_production_prematch_odds'",
    'activate_observed_soccer_ht_mappings','ARRAY_AGG(DISTINCT UPPER(p.outcome_type))',
    "e.event_status IN ('not_started','scheduled')","e.provider_payload->>'startTimeConfirmed'",
    "m.is_live=FALSE","m.provider_payload->>'live'='false'","p.is_active=TRUE",
    "p.received_at >= now() - INTERVAL '3 hours'"
  ]) assert.ok(sportsbookHtMappingSchema.includes(token),token);
  assert.ok(sportsbookHtMappingSchema.includes("ARRAY['HOME','DRAW','AWAY']::text[]"));
  assert.ok(sportsbookHtMappingSchema.includes("ARRAY['HOME_HANDICAP','AWAY_HANDICAP']::text[]"));
  assert.ok(sportsbookHtMappingSchema.includes("ARRAY['OVER','UNDER']::text[]"));
  assert.doesNotMatch(sportsbookHtMappingSchema,/\\bDROP\\s+TABLE\\b|\\bTRUNCATE\\b|\\bDELETE\\s+FROM\\b/i);
});

test('Soccer HT mapping reconciles provider market labels by canonical ID before strict outcome verification',()=>{for(const token of ['provider_market_name = observed.market_name','activate_observed_soccer_ht_mappings_strict_v1()','sr:market:60','sr:market:66','sr:market:68'])assert.ok(sportsbookHtMarketNameReconciliation.includes(token),token);assert.ok(sportsbookHtMarketNameReconciliation.includes('RETURN public.activate_observed_soccer_ht_mappings_strict_v1()'));});





test('OC Core-derived Soccer HT v2 candidates are retired without touching HT result settlement',()=>{
  for(const token of ["provider_product='oddscomparison-prematch-v2'","period_code='HT'","mapping_status='PENDING'","enabled=FALSE","OC_US_V2_DOES_NOT_PROVIDE_SOCCER_HT_MARKETS","DROP FUNCTION IF EXISTS public.activate_observed_soccer_ht_mappings()","DROP FUNCTION IF EXISTS public.activate_observed_soccer_ht_mappings_strict_v1()"])
    assert.ok(sportsbookHtRetirementMigration.includes(token),token);
  assert.ok(sportsbookHtRetirementMigration.includes("settlement_period"));
  assert.doesNotMatch(sportsbookHtRetirementMigration,/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
  assert.ok(sportsbookSettlementService.includes("regular_period"));
});


test('Regular v1 HT migration and go-live verifier require ticket leg provider_product and validate its sole HT mapping',async()=>{
  const verifier = await readFile(new URL('../migrations/verify-sportsbook-v2-go-live.js',import.meta.url),'utf8');
  const migration = await readFile(new URL('../migrations/059_sportsbook_regular_v1_ht_1x2_mapping.sql',import.meta.url),'utf8');
  assert.ok(verifier.includes('"059_sportsbook_regular_v1_ht_1x2_mapping.sql"'));
  assert.ok(verifier.includes("('sportsbook_v2_ticket_legs','provider_product')"));
  assert.ok(verifier.includes('columns: 29'));
  assert.ok(verifier.includes("pm.provider_product='oddscomparison-regular-v1'"));
  assert.ok(verifier.includes("pm.provider_market_id='102'"));
  assert.ok(verifier.includes("pm.provider_market_name='1x2_half_time'"));
  assert.ok(verifier.includes("regularV1HtMappingCount !== 1"));
  assert.ok(verifier.includes("PENDING_OBSERVED_REGULAR_V1_MARKET"));
  assert.ok(verifier.includes("retiredPrematchV2HtCandidates"));
  assert.ok(verifier.includes("Legacy Prematch v2 HT mapping is not retired"));
  assert.ok(verifier.includes("pendingHtMappingCount !== 3"));
  assert.doesNotMatch(verifier,/const htVerified =/);
  assert.ok(migration.includes('ADD COLUMN IF NOT EXISTS provider_product TEXT'));
  assert.ok(migration.includes("'oddscomparison-regular-v1'"));
  assert.ok(migration.includes("'PENDING'"));
});
