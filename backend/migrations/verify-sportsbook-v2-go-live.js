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
  "053_sportsbook_v2_asian_handicap_totals_catalog.sql",
  "054_supabase_member_history_outbox.sql",
  "055_sportsbook_v2_verify_asian_handicap_totals_mappings.sql",
  "056_sportsbook_v2_observed_soccer_ht_mappings.sql"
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
      ('sportsbook_v2_ticket_legs','period_code'),
      ('sportsbook_v2_ticket_legs','provider_event_id'),
      ('sportsbook_v2_ticket_legs','ticket_id'),
      ('sportsbook_v2_tickets','settled_at')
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
    SELECT pm.provider_market_id,pm.provider_market_name,pm.period_code,
           pm.mapping_status,pm.enabled,catalog.enabled AS catalog_enabled,
           pm.outcomes,pm.market_code,pm.mapping_version,
           pm.provider_definition->>'specifiers' AS specifiers,
           pm.provider_definition->>'verification_source' AS verification_source
    FROM sportsbook_v2_provider_market_mappings pm
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=pm.market_code
    WHERE pm.provider_product='oddscomparison-prematch-v2'
      AND pm.sport_id='sr:sport:1'
      AND pm.period_code IN ('FT','HT')
      AND pm.mapping_status='VERIFIED'
      AND pm.enabled=TRUE
      AND catalog.enabled=TRUE
      AND pm.mapping_version >= 2
      AND pm.provider_definition->>'specifiers'=''
      AND pm.market_code = ANY($1::text[])
  `, [[
    "SOCCER_1X2_3WAY",
    "SOCCER_ASIAN_HANDICAP_2WAY",
    "SOCCER_TOTALS_2WAY"
  ]]);
  const expectedMappings = [
    {
      period: "FT", id: "sr:market:1", name: "1x2", code: "SOCCER_1X2_3WAY",
      outcomes: { HOME: "HOME", DRAW: "DRAW", AWAY: "AWAY" }
    },
    {
      period: "FT", id: "sr:market:16", name: "handicap", code: "SOCCER_ASIAN_HANDICAP_2WAY",
      outcomes: { HOME_HANDICAP: "HOME_HANDICAP", AWAY_HANDICAP: "AWAY_HANDICAP" }
    },
    {
      period: "FT", id: "sr:market:18", name: "total", code: "SOCCER_TOTALS_2WAY",
      outcomes: { OVER: "OVER", UNDER: "UNDER" }
    },
    {
      period: "HT", id: "sr:market:60", name: "1st half 1x2", code: "SOCCER_1X2_3WAY",
      outcomes: { HOME: "HOME", DRAW: "DRAW", AWAY: "AWAY" },
      verificationSource: "observed_production_prematch_odds"
    },
    {
      period: "HT", id: "sr:market:66", name: "1st half handicap", code: "SOCCER_ASIAN_HANDICAP_2WAY",
      outcomes: { HOME_HANDICAP: "HOME_HANDICAP", AWAY_HANDICAP: "AWAY_HANDICAP" },
      verificationSource: "observed_production_prematch_odds"
    },
    {
      period: "HT", id: "sr:market:68", name: "1st half total", code: "SOCCER_TOTALS_2WAY",
      outcomes: { OVER: "OVER", UNDER: "UNDER" },
      verificationSource: "observed_production_prematch_odds"
    }
  ];
  if (mapping.rows.length !== expectedMappings.length) {
    throw new Error(`Expected three verified Soccer FT and three observed HT mappings; found ${mapping.rows.length}`);
  }
  for (const expected of expectedMappings) {
    const row = mapping.rows.find(item =>
      item.period_code === expected.period &&
      item.provider_market_id === expected.id &&
      item.provider_market_name === expected.name &&
      item.market_code === expected.code
    );
    const actualOutcomes = row?.outcomes && typeof row.outcomes === "object" ? row.outcomes : {};
    const expectedKeys = Object.keys(expected.outcomes).sort();
    const actualKeys = Object.keys(actualOutcomes).sort();
    if (!row || row.mapping_status !== "VERIFIED" || row.enabled !== true ||
        row.catalog_enabled !== true || row.mapping_version < 2 || row.specifiers !== "" ||
        (expected.verificationSource && row.verification_source !== expected.verificationSource) ||
        JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys) ||
        expectedKeys.some(key => actualOutcomes[key] !== expected.outcomes[key])) {
      throw new Error(`Official Soccer ${expected.period} mapping is missing or invalid: ${expected.id}`);
    }
  }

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
    columns: 24,
    settlementCatalog: 2,
    indexes: requiredIndexes.length,
    officialMappings: { FT: 3, HT: 3 },
    htMappingVerification: "OBSERVED_ACTIVE_PREMATCH_ODDS"
  }));
} finally {
  await pool.end();
}
