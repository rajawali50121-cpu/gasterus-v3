import pg from "pg";

const { Pool } = pg;
const connectionString = String(process.env.DATABASE_URL || "").trim();
if (!connectionString) throw new Error("DATABASE_URL is required for sportsbook migration verification");

const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
const requiredMigrations = [
  "045_sportsbook_v2_result_receipt_times.sql",
  "046_sportsbook_v2_bet_acceptance.sql",
  "047_sportsbook_v2_result_correction_review.sql",
  "048_sportsbook_v2_official_1x2_mapping_candidate.sql",
  "049_sportsbook_v2_verify_soccer_ft_1x2_mapping.sql",
  "050_sportsbook_v2_regulation_time_results.sql",
  "051_sportsbook_v2_reviewed_result_snapshot.sql",
  "052_sportsbook_v2_asian_handicap_totals_settlement.sql",
  "053_sportsbook_v2_asian_handicap_totals_catalog.sql"
];
const requiredIndexes = [
  "sportsbook_v2_event_results_received_at_idx",
  "sportsbook_v2_result_revisions_receipt_version_uq",
  "sportsbook_v2_prices_bet_freshness_idx",
  "sportsbook_v2_open_tickets_idx",
  "sportsbook_v2_ticket_review_queue_idx"
];

try {
  const columns = await pool.query(`
    SELECT required.table_name, required.column_name
    FROM (VALUES
      ('sportsbook_v2_event_results','received_at'),
      ('sportsbook_v2_prices','received_at'),
      ('sportsbook_v2_tickets','settlement_ledger_transaction_id'),
      ('sportsbook_v2_tickets','review_required'),
      ('sportsbook_v2_tickets','review_reason'),
      ('sportsbook_v2_tickets','review_detected_at'),
      ('sportsbook_v2_tickets','reviewed_at'),
      ('sportsbook_v2_tickets','reviewed_by'),
      ('sportsbook_v2_tickets','review_note'),
      ('sportsbook_v2_tickets','reviewed_result_snapshot'),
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
      ('sportsbook_v2_ticket_legs','period_code')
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

  const mapping = await pool.query(`
    SELECT pm.mapping_status,pm.enabled,catalog.enabled AS catalog_enabled,
           pm.outcomes,pm.market_code
    FROM sportsbook_v2_provider_market_mappings pm
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=pm.market_code
    WHERE pm.provider_product='oddscomparison-prematch-v2'
      AND pm.sport_id='sr:sport:1'
      AND pm.provider_market_id='sr:market:1'
      AND pm.provider_market_name='1x2'
      AND pm.period_code='FT'
      AND pm.market_code='SOCCER_1X2_3WAY'
  `);
  const candidate = mapping.rows[0];
  if (!candidate || candidate.mapping_status !== "VERIFIED" || candidate.enabled !== true ||
      candidate.catalog_enabled !== true ||
      candidate.outcomes?.HOME !== "HOME" ||
      candidate.outcomes?.DRAW !== "DRAW" ||
      candidate.outcomes?.AWAY !== "AWAY" ||
      Object.keys(candidate.outcomes || {}).length !== 3) {
    throw new Error("Official Soccer FT 1X2 mapping must be VERIFIED/enabled with uppercase canonical outcome keys");
  }

  const settlementCatalog = await pool.query(`
    SELECT market_code,sport_id,settlement_rule
    FROM sportsbook_v2_market_catalog
    WHERE market_code = ANY($1::text[])
  `, [["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]]);
  const settlementCatalogByCode = new Map(settlementCatalog.rows.map(row => [row.market_code, row]));
  for (const marketCode of ["SOCCER_ASIAN_HANDICAP_2WAY", "SOCCER_TOTALS_2WAY"]) {
    const row = settlementCatalogByCode.get(marketCode);
    if (!row || row.sport_id !== "sr:sport:1" || row.settlement_rule !== marketCode) {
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
        OR COALESCE(provider_payload->'soccer_v4'->>'review_required','false') = 'true'
        OR COALESCE(provider_payload->'soccer_v4'->>'decided_by_fed','false') = 'true'
        OR COALESCE(provider_payload->'soccer_v4'->>'scout_abandoned','false') = 'true'
      )
  `);
  if (Number(unscopedResults.rows[0]?.count || 0) > 0) {
    throw new Error("Verified Soccer results must carry the NORMAL_TIME score-period marker");
  }

  console.log(JSON.stringify({
    status: "verified",
    migrations: requiredMigrations.length,
    columns: 23,
    settlementCatalog: 2,
    indexes: requiredIndexes.length,
    officialMapping: "VERIFIED_ENABLED"
  }));
} finally {
  await pool.end();
}
