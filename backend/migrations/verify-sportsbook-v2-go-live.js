import { query, closeDatabase } from "../src/db.js";

const REQUIRED_TABLES = [
  "users",
  "ledger_accounts",
  "ledger_transactions",
  "ledger_entries",
  "sportsbook_v2_events",
  "sportsbook_v2_markets",
  "sportsbook_v2_prices",
  "sportsbook_v2_tickets",
  "sportsbook_v2_ticket_legs",
  "sportsbook_v2_event_results",
  "sportsbook_v2_result_review_events",
  "sportsbook_internal_markets",
  "sportsbook_internal_selections",
  "sportsbook_internal_exposure"
];

try {
  const result = await query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=ANY($1::text[])",
    [REQUIRED_TABLES]
  );
  const present = new Set((result.rows || []).map(row => row.table_name));
  const missing = REQUIRED_TABLES.filter(name => !present.has(name));
  if (missing.length) {
    throw new Error(`SPORTSBOOK_SCHEMA_INCOMPLETE: ${missing.join(", ")}`);
  }
  process.stdout.write(`SPORTSBOOK_INTERNAL_SCHEMA_READY ${JSON.stringify({ tables: REQUIRED_TABLES.length })}\n`);
} finally {
  await closeDatabase();
}
