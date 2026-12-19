import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Supabase PostgreSQL 17 and TLS preflight runs before migration lock and DDL", async () => {
  const source = await readFile(new URL("../migrations/migrate.js", import.meta.url), "utf8");
  const providerGuard = source.indexOf('DATABASE_PROVIDER || ""');
  const versionGuard = source.indexOf("server_version_num");
  const tlsGuard = source.indexOf("pg_stat_ssl");
  const advisoryLock = source.indexOf("pg_advisory_lock");
  const migrationDdl = source.indexOf("await client.query(sql)");

  assert.ok(providerGuard >= 0);
  assert.ok(versionGuard > providerGuard);
  assert.ok(tlsGuard > providerGuard);
  assert.ok(advisoryLock > tlsGuard);
  assert.ok(migrationDdl > advisoryLock);
  assert.match(source, /Supabase migration target must run PostgreSQL 17/);
  assert.match(source, /Supabase migration connection must use TLS encryption/);
});

test("Supabase schema readiness verifies PostgreSQL 17, TLS and all expected backend migrations", async () => {
  const source = await readFile(new URL("../migrations/schema-ready.js", import.meta.url), "utf8");
  assert.match(source, /server_version_num/);
  assert.match(source, /pg_stat_ssl/);
  assert.match(source, /Supabase primary database must run PostgreSQL 17/);
  assert.match(source, /Supabase primary database connection must use TLS encryption/);
  assert.match(source, /const missing = expected\.filter/);
  assert.match(source, /Missing database migrations/);
});

test("Supabase primary migration uses a scoped provider flag and disables the redundant outbox triggers", async () => {
  const runner = await readFile(new URL("../migrations/migrate.js", import.meta.url), "utf8");
  assert.match(runner, /SET LOCAL app\.gasterus_database_provider = 'supabase'/);

  const migration = await readFile(new URL("../migrations/068_supabase_primary_disable_history_outbox.sql", import.meta.url), "utf8");
  assert.match(migration, /current_setting\('app\.gasterus_database_provider', true\) = 'supabase'/);
  for (const trigger of [
    "supabase_member_history_sportsbook_ticket",
    "supabase_member_history_settlement_revision",
    "supabase_member_history_ledger_transaction",
    "supabase_member_history_wallet_request",
    "supabase_member_history_money_event",
    "supabase_member_history_legacy_bet_order"
  ]) {
    assert.match(migration, new RegExp(`DROP TRIGGER IF EXISTS ${trigger}`));
  }

  const verifier = await readFile(new URL("../migrations/verify-sportsbook-v2-go-live.js", import.meta.url), "utf8");
  assert.match(verifier, /068_supabase_primary_disable_history_outbox\.sql/);
  const projection = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(projection, /!isSupabasePrimaryDatabase\(\)/);
});

test("Supabase primary migration revokes current and future public-schema API grants", async () => {
  const migration = await readFile(new URL("../migrations/069_supabase_primary_lockdown_public_schema.sql", import.meta.url), "utf8");
  assert.match(migration, /REVOKE ALL ON SCHEMA public FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public/);
  assert.match(migration, /REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /ALTER DEFAULT PRIVILEGES FOR ROLE postgres\s+REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC/);
});
