import pg from "pg";
import { shouldUsePostgresSsl, normalizeSupabasePgConnectionString, getSupabasePgSslOptions } from "../src/postgres-ssl.js";

const { Pool } = pg;
const rawConnectionString = String(process.env.DATABASE_URL || "").trim();
if (!rawConnectionString) throw new Error("DATABASE_URL is required for sportsbook migration verification");
const connectionString = normalizeSupabasePgConnectionString(rawConnectionString);
const databaseProvider = String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase();
const pool = new Pool({
  connectionString,max:1,connectionTimeoutMillis:10_000,
  ssl:databaseProvider==="supabase"
    ?getSupabasePgSslOptions(process.env)
    :(shouldUsePostgresSsl(connectionString)?{rejectUnauthorized:true}:undefined)
});
const requiredMigrations = [
  "045_sportsbook_v2_result_receipt_times.sql",
  "046_sportsbook_v2_bet_acceptance.sql",
  "047_sportsbook_v2_result_correction_review.sql",
  "048_sportsbook_v2_official_1x2_mapping_candidate.sql",
  "049_sportsbook_v2_verify_soccer_ft_1x2_mapping.sql",
  "050_sportsbook_v2_regulation_time_results.sql",
  "051_sportsbook_v2_reviewed_result_snapshot.sql",
  "052_sportsbook_v2_asian_handicap_totals_settlement.sql",
  "053_sportsbook_v2_asian_handicap_totals_catalog.sql",
  "054_supabase_member_history_outbox.sql",
  "055_sportsbook_v2_verify_asian_handicap_totals_mappings.sql",
  "056_sportsbook_v2_observed_soccer_ht_mappings.sql",
  "057_sportsbook_v2_ht_market_name_reconciliation.sql",
  "058_sportsbook_v2_retire_oc_core_ht_candidates.sql",
  "059_sportsbook_regular_v1_ht_1x2_mapping.sql",
  "060_sportsbook_v2_remove_manual_result_review.sql",
  "061_sportsbook_v2_restore_result_correction_review.sql",
  "062_sportsbook_v2_event_scoped_result_review.sql",
  "051_sportsbook_internal_odds_engine.sql",
  "052_sportsbook_internal_pricing_contract.sql",
  "064_sportsbook_internal_betting_integration.sql",
  "065_sportsbook_soccer_v4_timeline_events.sql",
  "066_sportsbook_internal_model_ratings.sql",
  "067_sportsbook_internal_exposure_release.sql",
  "068_supabase_primary_disable_history_outbox.sql",
  "069_supabase_primary_lockdown_public_schema.sql",
  "070_sportsbook_settlement_contra_entries.sql",
  "075_regular_v1_ft_mapping_verification.sql"
];
const requiredIndexes = [
  "sportsbook_v2_event_results_received_at_idx",
  "sportsbook_v2_result_revisions_receipt_version_uq",
  "sportsbook_v2_prices_bet_freshness_idx",
  "sportsbook_v2_open_tickets_idx",
  "sportsbook_v2_ticket_review_queue_idx",
  "sportsbook_v2_result_review_events_event_idx",
  "sportsbook_internal_model_results_processed_idx",
  "sportsbook_internal_exposure_movements_ticket_idx",
  "sportsbook_internal_exposure_movements_leg_cycle_uq",
  "sportsbook_internal_exposure_reinstatements_ticket_idx",
];

try {
  const columns = await pool.query(`
    SELECT required.table_name, required.column_name
    FROM (VALUES
      ('sportsbook_v2_event_results','received_at'),
      ('sportsbook_v2_prices','received_at'),
      ('sportsbook_v2_tickets','settlement_ledger_transaction_id'),
      ('sportsbook_v2_ticket_legs','provider_market_name'),
      ('sportsbook_v2_ticket_legs','provider_book_name'),
      ('sportsbook_v2_ticket_legs','provider_outcome_name'),
      ('sportsbook_v2_ticket_legs','provider_outcome_type'),
      ('sportsbook_v2_ticket_legs','price_received_at'),
      ('sportsbook_v2_ticket_legs','market_code'),
      ('sportsbook_v2_ticket_legs','outcome_code'),
      ('sportsbook_v2_ticket_legs','settlement_rule'),
      ('sportsbook_v2_ticket_legs','mapping_version'),
      ('sportsbook_v2_ticket_legs','line_value'),
      ('sportsbook_v2_ticket_legs','period_code'),
      ('sportsbook_v2_ticket_legs','provider_event_id'),
      ('sportsbook_v2_ticket_legs','provider_product'),
      ('sportsbook_v2_ticket_legs','ticket_id'),
      ('sportsbook_v2_tickets','settled_at'),
      ('sportsbook_v2_tickets','review_required'),
      ('sportsbook_v2_tickets','review_reason'),
      ('sportsbook_v2_tickets','review_detected_at'),
      ('sportsbook_v2_tickets','reviewed_at'),
      ('sportsbook_v2_tickets','reviewed_by'),
      ('sportsbook_v2_tickets','review_note'),
      ('sportsbook_v2_tickets','reviewed_result_snapshot'),
      ('sportsbook_v2_result_review_events','ticket_id'),
      ('sportsbook_v2_result_review_events','provider_event_id'),
      ('sportsbook_v2_result_review_events','review_reason'),
      ('sportsbook_v2_result_review_events','review_detected_at'),
      ('sportsbook_internal_markets','odds_expires_at'),
      ('sportsbook_internal_markets','line_value'),
      ('sportsbook_internal_selections','line_value'),
      ('sportsbook_internal_selections','odds_decimal'),
      ('sportsbook_internal_exposure','gross_liability'),
      ('sportsbook_internal_betstops','source_event_key'),
      ('sportsbook_v2_ticket_legs','internal_market_id'),
      ('sportsbook_v2_ticket_legs','internal_selection_id'),
      ('sportsbook_v2_ticket_legs','pricing_source'),
      ('sportsbook_soccer_v4_timeline_events','timeline_event_id'),
      ('sportsbook_internal_markets','odds_origin'),
      ('sportsbook_internal_team_ratings','elo_rating'),
      ('sportsbook_internal_team_ratings','matches_played'),
      ('sportsbook_internal_model_results','home_elo_before'),
      ('sportsbook_internal_model_results','away_elo_before'),
      ('sportsbook_internal_exposure_movements','ticket_leg_id'),
      ('sportsbook_internal_exposure_movements','stake_released'),
      ('sportsbook_internal_exposure_movements','liability_released'),
      ('sportsbook_internal_exposure_movements','release_cycle'),
      ('sportsbook_internal_exposure_reinstatements','ticket_id'),
      ('sportsbook_internal_exposure_reinstatements','ticket_leg_id'),
      ('sportsbook_internal_exposure_reinstatements','settlement_revision_id'),
      ('sportsbook_internal_exposure_reinstatements','stake_restored'),
      ('sportsbook_internal_exposure_reinstatements','liability_restored')
    ) AS required(table_name, column_name)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema='public'
      AND actual.table_name=required.table_name
      AND actual.column_name=required.column_name
    WHERE actual.column_name IS NULL
  `);
  if (columns.rows.length) {
    throw new Error(`Missing sportsbook migration columns: ${columns.rows.map(row => `${row.table_name}.${row.column_name}`).join(", ")}`);
  }

  const internalConstraints = await pool.query(`
    SELECT conname
    FROM pg_constraint
    WHERE conname = ANY($1::text[])
  `, [[
    "sportsbook_v2_ticket_legs_internal_identity_ck",
    "sportsbook_v2_ticket_legs_pricing_source_check",
    "sportsbook_v2_ticket_legs_market_fk"
  ]]);
  const constraintNames = new Set(internalConstraints.rows.map(row => row.conname));
  if (!constraintNames.has("sportsbook_v2_ticket_legs_internal_identity_ck")) {
    throw new Error("Missing internal sportsbook ticket provenance constraint");
  }

  const migrations = await pool.query(
    "SELECT version FROM schema_migrations WHERE version = ANY($1::text[])",
    [requiredMigrations]
  );
  const applied = new Set(migrations.rows.map(row => row.version));
  const missingMigrations = requiredMigrations.filter(version => !applied.has(version));
  if (missingMigrations.length) throw new Error(`Missing sportsbook migrations: ${missingMigrations.join(", ")}`);

  const indexes = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1::text[])",
    [requiredIndexes]
  );
  const existingIndexes = new Set(indexes.rows.map(row => row.indexname));
  const missingIndexes = requiredIndexes.filter(name => !existingIndexes.has(name));
  if (missingIndexes.length) throw new Error(`Missing sportsbook migration indexes: ${missingIndexes.join(", ")}`);

  const regularV1Mapping = await pool.query(`
    SELECT pm.provider_market_id,pm.provider_market_name,pm.period_code,
           pm.mapping_status,pm.enabled,catalog.enabled AS catalog_enabled,
           catalog.settlement_rule,pm.outcomes,pm.market_code,pm.mapping_version,
           pm.provider_definition->>'source' AS source,
           pm.provider_definition->>'requires_observed_complete_market' AS requires_observed_complete_market,
           pm.provider_definition->>'verification_source' AS verification_source
    FROM sportsbook_v2_provider_market_mappings pm
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=pm.market_code
    WHERE pm.provider_product='oddscomparison-regular-v1'
      AND pm.sport_id='sr:sport:1'
      AND pm.provider_market_id='102'
      AND pm.provider_market_name='1x2_half_time'
      AND pm.period_code='HT'
      AND pm.market_code='SOCCER_1X2_3WAY'
  `);
  if (regularV1Mapping.rows.length !== 1) {
    throw new Error(`Expected exactly one Regular v1 Soccer HT 1X2 mapping; found ${regularV1Mapping.rows.length}`);
  }
  const regularHt = regularV1Mapping.rows[0];
  const regularBaseValid = regularHt.catalog_enabled === true &&
    regularHt.settlement_rule === 'SOCCER_1X2_3WAY' &&
    regularHt.source === 'official_odds_comparison_regular_v1' &&
    regularHt.requires_observed_complete_market === 'true';
  const regularOutcomesMatch = (actual, expected) => {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
    const actualKeys = Object.keys(actual).sort();
    const expectedKeys = Object.keys(expected).sort();
    return JSON.stringify(actualKeys) === JSON.stringify(expectedKeys) &&
      expectedKeys.every(key => actual[key] === expected[key]);
  };
  const regularPendingValid = regularHt.mapping_status === 'PENDING' &&
    regularHt.enabled === false &&
    regularHt.mapping_version === 1 &&
    regularOutcomesMatch(regularHt.outcomes, { home: 'HOME', draw: 'DRAW', away: 'AWAY' }) &&
    !regularHt.verification_source;
  const regularVerifiedValid = regularHt.mapping_status === 'VERIFIED' &&
    regularHt.enabled === true &&
    regularHt.mapping_version >= 2 &&
    regularOutcomesMatch(regularHt.outcomes, { HOME: 'HOME', DRAW: 'DRAW', AWAY: 'AWAY' }) &&
    regularHt.verification_source === 'observed_regular_v1_schedule_payload';
  if (!regularBaseValid || (!regularPendingValid && !regularVerifiedValid)) {
    throw new Error('Regular v1 Soccer HT 1X2 mapping has an unsafe or unverified state');
  }
  const regularV1HtMappingCount = regularVerifiedValid ? 1 : 0;
  if (process.env.SPORTSBOOK_REQUIRE_HT_MAPPINGS === "true" && regularV1HtMappingCount !== 1) {
    throw new Error('HT betting go-live blocked: Regular v1 Soccer HT 1X2 mapping is not verified from a complete observed market');
  }

  const regularFtMappings=await pool.query(`
    SELECT pm.provider_market_id,pm.provider_market_name,pm.period_code,
           pm.mapping_status,pm.enabled,catalog.enabled AS catalog_enabled,
           catalog.settlement_rule,pm.outcomes,pm.market_code,pm.mapping_version,
           pm.provider_definition->>'source' AS source,
           pm.provider_definition->>'requires_observed_complete_market' AS requires_observed_complete_market,
           pm.provider_definition->>'pricing_role' AS pricing_role,
           pm.provider_definition->>'verification_source' AS verification_source
    FROM sportsbook_v2_provider_market_mappings pm
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=pm.market_code
    WHERE pm.provider_product='oddscomparison-regular-v1'
      AND pm.sport_id='sr:sport:1'
      AND pm.period_code='FT'
      AND pm.provider_market_id=ANY(ARRAY['2','3','5']::text[])
    ORDER BY pm.provider_market_id
  `);
  const expectedFtMappings=[
    {id:"2",name:"3way",code:"SOCCER_1X2_3WAY",outcomes:{HOME:"HOME",DRAW:"DRAW",AWAY:"AWAY"}},
    {id:"3",name:"total",code:"SOCCER_TOTALS_2WAY",outcomes:{OVER:"OVER",UNDER:"UNDER"}},
    {id:"5",name:"asian_handicap",code:"SOCCER_ASIAN_HANDICAP_2WAY",outcomes:{HOME:"HOME",AWAY:"AWAY"}}
  ];
  const ftMappingById=new Map(regularFtMappings.rows.map(row=>[row.provider_market_id,row]));
  const ftMappingVerified=expectedFtMappings.every(expected=>{
    const row=ftMappingById.get(expected.id);
    if(!row||row.provider_market_name!==expected.name||row.period_code!=="FT"||
      row.market_code!==expected.code||row.catalog_enabled!==true||
      row.settlement_rule!==expected.code||row.source!=="official_odds_comparison_regular_v1"||
      row.requires_observed_complete_market!=="true"||row.pricing_role!=="benchmark_only"||
      !regularOutcomesMatch(row.outcomes,expected.outcomes))return false;
    const pending=row.mapping_status==="PENDING"&&row.enabled===false&&row.mapping_version===1&&!row.verification_source;
    const verified=row.mapping_status==="VERIFIED"&&row.enabled===true&&row.mapping_version>=2&&
      row.verification_source==="observed_regular_v1_schedule_payload";
    return pending||verified;
  });
  if(regularFtMappings.rows.length!==3||!ftMappingVerified){
    throw new Error("Regular v1 Soccer FT mapping registry is missing or has an unsafe state");
  }
  const regularFtVerifiedCount=regularFtMappings.rows.filter(row=>row.mapping_status==="VERIFIED"&&row.enabled===true).length;

  const settlementCatalog = await pool.query(`
    SELECT market_code,sport_id,settlement_rule,enabled
    FROM sportsbook_v2_market_catalog
    WHERE market_code = ANY($1::text[])
  `, [["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]]);
  const settlementCatalogByCode = new Map(settlementCatalog.rows.map(row => [row.market_code, row]));
  for (const marketCode of ["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]) {
    const row = settlementCatalogByCode.get(marketCode);
    if (!row || row.sport_id !== "sr:sport:1" || row.settlement_rule !== marketCode || row.enabled !== true) {
      throw new Error(`Missing or invalid Soccer settlement catalog contract: ${marketCode}`);
    }
  }

  const unscopedResults = await pool.query(`
    SELECT COUNT(*)::int AS count
    FROM sportsbook_v2_event_results
    WHERE result_source='sportradar-soccer-v4'
      AND verified=TRUE
      AND (
        COALESCE(provider_payload->'soccer_v4'->>'score_period','') <> 'NORMAL_TIME'
        OR COALESCE(provider_payload->'soccer_v4'->>'validation_required','false') = 'true'
        OR COALESCE(provider_payload->'soccer_v4'->>'decided_by_fed','false') = 'true'
        OR COALESCE(provider_payload->'soccer_v4'->>'scout_abandoned','false') = 'true'
      )
  `);
  if (Number(unscopedResults.rows[0]?.count || 0) > 0) {
    throw new Error("Verified Soccer results must carry the NORMAL_TIME score-period marker");
  }

  console.log(JSON.stringify({
    status: regularFtVerifiedCount===3
      ?(regularV1HtMappingCount===1?"internal_pricing_ready_regular_v1_ft_verified_ht_verified":"internal_pricing_ready_regular_v1_ft_verified_ht_pending")
      :"internal_pricing_ready_regular_v1_ft_mappings_pending",
    migrations: requiredMigrations.length,
    columns: 29,
    settlementCatalog: 2,
    indexes: requiredIndexes.length,
    providerFeedMappings: { regularV1Ht: regularV1HtMappingCount,regularV1FtVerified:regularFtVerifiedCount },
    ftMappingStatus:regularFtVerifiedCount===3?"READY":"PENDING_OBSERVED_REGULAR_V1_MARKET",
    htMappingStatus: regularV1HtMappingCount === 1 ? "READY" : "PENDING_OBSERVED_REGULAR_V1_MARKET",
    htGoLiveRequired: process.env.SPORTSBOOK_REQUIRE_HT_MAPPINGS === "true"
  }));
} finally {
  await pool.end();
}
