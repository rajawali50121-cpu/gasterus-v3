import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("sportsbook readiness verifier requires the Supabase reinstatement RLS migration", async () => {
  const verifier = await readFile(new URL("../migrations/verify-sportsbook-v2-go-live.js", import.meta.url), "utf8");
  const migration = await readFile(new URL("../migrations/071_supabase_sportsbook_reinstatements_rls.sql", import.meta.url), "utf8");

  const requiredMigrationsMatch = verifier.match(/const requiredMigrations = \[([\s\S]*?)\n\];/);
  assert.ok(requiredMigrationsMatch, "readiness verifier must declare its required migration list");
  assert.match(requiredMigrationsMatch[1], /071_supabase_sportsbook_reinstatements_rls\.sql/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(migration, /sportsbook_internal_exposure_reinstatements_service_role/);
});
