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
  assert.match(source, /Supabase migration connection must use verified TLS/);
});

test("Supabase schema readiness verifies PostgreSQL 17, TLS and all expected backend migrations", async () => {
  const source = await readFile(new URL("../migrations/schema-ready.js", import.meta.url), "utf8");
  assert.match(source, /server_version_num/);
  assert.match(source, /pg_stat_ssl/);
  assert.match(source, /Supabase primary database must run PostgreSQL 17/);
  assert.match(source, /Supabase primary database connection must use verified TLS/);
  assert.match(source, /const missing = expected\.filter/);
  assert.match(source, /Missing database migrations/);
});

test("Supabase primary migration runner disables the redundant Railway-to-Supabase outbox triggers", async () => {
  const source = await readFile(new URL("../migrations/migrate.js", import.meta.url), "utf8");
  assert.match(source, /DATABASE_PROVIDER \|\| ""\)\.trim\(\)\.toLowerCase\(\) === "supabase"/);
  for (const trigger of [
    "supabase_member_history_sportsbook_ticket",
    "supabase_member_history_settlement_revision",
    "supabase_member_history_ledger_transaction",
    "supabase_member_history_wallet_request",
    "supabase_member_history_money_event",
    "supabase_member_history_legacy_bet_order"
  ]) {
    assert.match(source, new RegExp(`DROP TRIGGER IF EXISTS ${trigger}`));
  }
  const projection = await readFile(new URL("../src/supabase-member-history.js", import.meta.url), "utf8");
  assert.match(projection, /!isSupabasePrimaryDatabase\(\)/);
});
