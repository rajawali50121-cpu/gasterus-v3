import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, resolveSupabasePgSslOptions } from "../src/postgres-ssl.js";

const { Pool } = pg;
const enabled = String(process.env.SUPABASE_PRIMARY_MIGRATION_TEST || "").toLowerCase() === "true";
const rawConnectionString = String(process.env.DATABASE_URL || "").trim();
const databaseProvider = String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase();
if (databaseProvider === "supabase" && rawConnectionString) assertSupabaseSessionConnection(rawConnectionString);
const connectionString = normalizeSupabasePgConnectionString(rawConnectionString, databaseProvider);

test("Supabase-primary migrations lock down public access and enable RLS for settlement reinstatements on PostgreSQL 17", {
  skip: !enabled || !connectionString
}, async () => {
  const pool = new Pool({ connectionString, max: 1, ssl: databaseProvider === "supabase" ? resolveSupabasePgSslOptions() : (shouldUsePostgresSsl(connectionString) ? { rejectUnauthorized: true } : undefined) });
  const client = await pool.connect();
  const triggerNames = [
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
      [triggerNames]
    );
    assert.equal(before.rows[0].count, triggerNames.length, "all legacy projection triggers must exist before primary-mode migrations");

    await client.query(`DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
    await client.query(`DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
    await client.query(`DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);

    // Reproduce Supabase's permissive public-schema ACL defaults in this isolated
    // PostgreSQL instance so the lockdown migration is tested against the actual risk.
    await client.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
        GRANT ALL ON TABLES TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
        GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
        GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    `);

    const historyMigration = await readFile(new URL("../migrations/068_supabase_primary_disable_history_outbox.sql", import.meta.url), "utf8");
    const securityMigration = await readFile(new URL("../migrations/069_supabase_primary_lockdown_public_schema.sql", import.meta.url), "utf8");
    const reinstatementRlsMigration = await readFile(new URL("../migrations/071_supabase_sportsbook_reinstatements_rls.sql", import.meta.url), "utf8");
    const functionSearchPathMigration = await readFile(new URL("../migrations/072_supabase_function_search_path_hardening.sql", import.meta.url), "utf8");
    const predictionSnapshotMigration = await readFile(new URL("../migrations/073_sportsbook_internal_prediction_snapshots.sql", import.meta.url), "utf8");
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL app.gasterus_database_provider = 'supabase'");
      await client.query(historyMigration);
      await client.query(securityMigration);
      await client.query(reinstatementRlsMigration);
      await client.query(functionSearchPathMigration);
      await client.query(predictionSnapshotMigration);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    const hardenedFunctions = await client.query(`
      SELECT p.proname,p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public'
        AND p.proname=ANY($1::text[])
    `, [[
      "activate_observed_regular_v1_ht_mappings",
      "enforce_ledger_transaction_balance",
      "enqueue_supabase_member_history",
      "enqueue_supabase_member_ledger_transaction",
      "mask_account_number",
      "prevent_audit_mutation",
      "prevent_ledger_mutation",
      "prevent_money_event_mutation",
      "prevent_provider_event_mutation",
      "verify_ledger_transaction_balance"
    ]]);
    assert.equal(hardenedFunctions.rowCount,10);
    for (const fn of hardenedFunctions.rows) {
      assert.ok(
        fn.proconfig?.includes("search_path=pg_catalog, public, pg_temp"),
        `${fn.proname} must use a pinned trusted search_path`
      );
    }

    const snapshotSecurity = await client.query(`
      SELECT c.relrowsecurity AS rls_enabled,
             has_table_privilege('anon','public.sportsbook_internal_prediction_snapshots','SELECT') AS anon_select,
             has_table_privilege('authenticated','public.sportsbook_internal_prediction_snapshots','SELECT') AS authenticated_select,
             has_table_privilege('service_role','public.sportsbook_internal_prediction_snapshots','INSERT') AS service_insert,
             EXISTS(
               SELECT 1 FROM pg_trigger t
               WHERE t.tgrelid='public.sportsbook_internal_prediction_snapshots'::regclass
                 AND t.tgname='sportsbook_internal_prediction_snapshot_immutable'
                 AND NOT t.tgisinternal
             ) AS immutable_trigger
      FROM pg_class c
      WHERE c.oid='public.sportsbook_internal_prediction_snapshots'::regclass
    `);
    assert.equal(snapshotSecurity.rows[0].rls_enabled,true);
    assert.equal(snapshotSecurity.rows[0].anon_select,false);
    assert.equal(snapshotSecurity.rows[0].authenticated_select,false);
    assert.equal(snapshotSecurity.rows[0].service_insert,true);
    assert.equal(snapshotSecurity.rows[0].immutable_trigger,true);

    const snapshotFixture=`sr:sport_event:snapshot-test-${Date.now()}`;
    const insertedSnapshot=await client.query(`
      INSERT INTO public.sportsbook_internal_prediction_snapshots(
        provider_event_id,model_version,forecast_hash,home_team_id,away_team_id,
        kickoff_at,predicted_at,expected_home_goals,expected_away_goals,
        home_elo_before,away_elo_before,home_matches_before,away_matches_before,forecasts
      ) VALUES($1,'test-model-v1',$2,'test-home','test-away',
        now()+interval '1 hour',now(),1.4,1.1,1500,1500,0,0,'{}'::jsonb)
      RETURNING id
    `,[snapshotFixture,"0".repeat(64)]);
    assert.equal(insertedSnapshot.rowCount,1);

    // Savepoints require an explicit transaction; keep both immutable-trigger
    // probes isolated so the expected SQLSTATE does not abort the test session.
    await client.query("BEGIN");
    await client.query("SAVEPOINT snapshot_update_guard");
    let updateGuardError=null;
    try {
      await client.query(
        "UPDATE public.sportsbook_internal_prediction_snapshots SET forecasts='{}'::jsonb WHERE id=$1",
        [insertedSnapshot.rows[0].id]
      );
    } catch(error) {
      updateGuardError=error;
      await client.query("ROLLBACK TO SAVEPOINT snapshot_update_guard");
    }
    assert.equal(updateGuardError?.code,"55000");
    assert.match(updateGuardError?.message||"",/INTERNAL_PREDICTION_SNAPSHOT_IMMUTABLE/);

    await client.query("SAVEPOINT snapshot_delete_guard");
    let deleteGuardError=null;
    try {
      await client.query(
        "DELETE FROM public.sportsbook_internal_prediction_snapshots WHERE id=$1",
        [insertedSnapshot.rows[0].id]
      );
    } catch(error) {
      deleteGuardError=error;
      await client.query("ROLLBACK TO SAVEPOINT snapshot_delete_guard");
    }
    assert.equal(deleteGuardError?.code,"55000");
    assert.match(deleteGuardError?.message||"",/INTERNAL_PREDICTION_SNAPSHOT_IMMUTABLE/);
    const snapshotStillExists=await client.query(
      "SELECT 1 FROM public.sportsbook_internal_prediction_snapshots WHERE id=$1",
      [insertedSnapshot.rows[0].id]
    );
    assert.equal(snapshotStillExists.rowCount,1);
    await client.query("COMMIT");

    const triggersAfter = await client.query(
      "SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal AND tgname = ANY($1::text[])",
      [triggerNames]
    );
    assert.equal(triggersAfter.rows[0].count, 0, "Supabase primary mode must remove redundant projection triggers");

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

    const reinstatementAccess = await client.query(`
      SELECT relation.relrowsecurity AS rls_enabled,
             has_table_privilege('anon','public.sportsbook_internal_exposure_reinstatements','SELECT') AS anon_select,
             has_table_privilege('authenticated','public.sportsbook_internal_exposure_reinstatements','SELECT') AS authenticated_select,
             has_table_privilege('service_role','public.sportsbook_internal_exposure_reinstatements','SELECT') AS service_select,
             EXISTS (
               SELECT 1 FROM pg_policies
               WHERE schemaname='public'
                 AND tablename='sportsbook_internal_exposure_reinstatements'
                 AND policyname='sportsbook_internal_exposure_reinstatements_service_role'
             ) AS service_policy
      FROM pg_class relation
      WHERE relation.oid='public.sportsbook_internal_exposure_reinstatements'::regclass
    `);
    assert.equal(reinstatementAccess.rows[0].rls_enabled, true);
    assert.equal(reinstatementAccess.rows[0].anon_select, false);
    assert.equal(reinstatementAccess.rows[0].authenticated_select, false);
    assert.equal(reinstatementAccess.rows[0].service_select, true);
    assert.equal(reinstatementAccess.rows[0].service_policy, true);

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

    await client.query(`
      CREATE FUNCTION public.supabase_primary_privilege_probe_fn()
      RETURNS integer LANGUAGE sql AS $fn$ SELECT 1 $fn$;
    `);
    const futureFunctionAccess = await client.query(`
      SELECT has_function_privilege('anon','public.supabase_primary_privilege_probe_fn()','EXECUTE') AS anon_execute,
             has_function_privilege('authenticated','public.supabase_primary_privilege_probe_fn()','EXECUTE') AS authenticated_execute,
             has_function_privilege('service_role','public.supabase_primary_privilege_probe_fn()','EXECUTE') AS service_execute
    `);
    assert.equal(futureFunctionAccess.rows[0].anon_execute, false);
    assert.equal(futureFunctionAccess.rows[0].authenticated_execute, false);
    assert.equal(futureFunctionAccess.rows[0].service_execute, true);
    await client.query("DROP FUNCTION public.supabase_primary_privilege_probe_fn()");

    await client.query("CREATE SEQUENCE public.supabase_primary_privilege_probe_seq");
    const futureSequenceAccess = await client.query(`
      SELECT has_sequence_privilege('anon','public.supabase_primary_privilege_probe_seq','USAGE') AS anon_usage,
             has_sequence_privilege('authenticated','public.supabase_primary_privilege_probe_seq','USAGE') AS authenticated_usage,
             has_sequence_privilege('service_role','public.supabase_primary_privilege_probe_seq','USAGE') AS service_usage
    `);
    assert.equal(futureSequenceAccess.rows[0].anon_usage, false);
    assert.equal(futureSequenceAccess.rows[0].authenticated_usage, false);
    assert.equal(futureSequenceAccess.rows[0].service_usage, true);
    await client.query("DROP SEQUENCE public.supabase_primary_privilege_probe_seq");

  } finally {
    client.release();
    await pool.end();
  }
});
