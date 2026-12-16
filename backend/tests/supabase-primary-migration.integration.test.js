import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";

const { Pool } = pg;
const enabled = String(process.env.SUPABASE_PRIMARY_MIGRATION_TEST || "").toLowerCase() === "true";
const connectionString = String(process.env.DATABASE_URL || "").trim();

test("Supabase-primary migration disables redundant history outbox triggers on PostgreSQL 17", {
  skip: !enabled || !connectionString
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const names = [
    "supabase_member_history_sportsbook_ticket",
    "supabase_member_history_settlement_revision",
    "supabase_member_history_ledger_transaction",
    "supabase_member_history_wallet_request",
    "supabase_member_history_money_event",
    "supabase_member_history_legacy_bet_order"
  ];
  try {
    const before = await client.query(
      "SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal AND tgname = ANY($1::text[])",
      [names]
    );
    assert.equal(before.rows[0].count, names.length, "all legacy projection triggers must exist before the primary-mode migration");

    const migration = await readFile(new URL("../migrations/068_supabase_primary_disable_history_outbox.sql", import.meta.url), "utf8");
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL app.gasterus_database_provider = 'supabase'");
      await client.query(migration);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    const after = await client.query(
      "SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal AND tgname = ANY($1::text[])",
      [names]
    );
    assert.equal(after.rows[0].count, 0, "Supabase primary mode must remove all redundant projection triggers");
  } finally {
    client.release();
    await pool.end();
  }
});
