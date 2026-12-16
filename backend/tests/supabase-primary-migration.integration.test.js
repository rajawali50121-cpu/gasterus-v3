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

    await client.query(`DO $ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $;`);
    await client.query(`DO $ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $;`);
    await client.query(`DO $ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $;`);

    const migration = await readFile(new URL("../migrations/068_supabase_primary_disable_history_outbox.sql", import.meta.url), "utf8");
    const securityMigration = await readFile(new URL("../migrations/069_supabase_primary_lockdown_public_schema.sql", import.meta.url), "utf8");
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL app.gasterus_database_provider = 'supabase'");
      await client.query(migration);
      await client.query(securityMigration);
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

    const access = await client.query(`
      SELECT has_schema_privilege('anon','public','USAGE') AS anon_schema,
             has_schema_privilege('authenticated','public','USAGE') AS authenticated_schema,
             has_schema_privilege('service_role','public','USAGE') AS service_schema,
             has_table_privilege('anon','public.users','SELECT') AS anon_users,
             has_table_privilege('authenticated','public.users','SELECT') AS authenticated_users,
             has_table_privilege('service_role','public.users','SELECT') AS service_users
    `);
    assert.equal(access.rows[0].anon_schema, false);
    assert.equal(access.rows[0].authenticated_schema, false);
    assert.equal(access.rows[0].service_schema, true);
    assert.equal(access.rows[0].anon_users, false);
    assert.equal(access.rows[0].authenticated_users, false);
    assert.equal(access.rows[0].service_users, true);

    await client.query("CREATE TABLE public.supabase_primary_privilege_probe(id bigint)");
    const futureAccess = await client.query(`
      SELECT has_table_privilege('anon','public.supabase_primary_privilege_probe','SELECT') AS anon_select,
             has_table_privilege('authenticated','public.supabase_primary_privilege_probe','SELECT') AS authenticated_select,
             has_table_privilege('service_role','public.supabase_primary_privilege_probe','SELECT') AS service_select
    `);
    assert.equal(futureAccess.rows[0].anon_select, false);
    assert.equal(futureAccess.rows[0].authenticated_select, false);
    assert.equal(futureAccess.rows[0].service_select, true);
    await client.query("DROP TABLE public.supabase_primary_privilege_probe");
  } finally {
    client.release();
    await pool.end();
  }
});
