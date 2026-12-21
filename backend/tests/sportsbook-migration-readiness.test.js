import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("sportsbook readiness verifier requires reinstatement RLS and function search-path migrations", async () => {
  const verifier = await readFile(new URL("../migrations/verify-sportsbook-v2-go-live.js", import.meta.url), "utf8");
  const reinstatementRls = await readFile(new URL("../migrations/071_supabase_sportsbook_reinstatements_rls.sql", import.meta.url), "utf8");
  const searchPathHardening = await readFile(new URL("../migrations/072_supabase_function_search_path_hardening.sql", import.meta.url), "utf8");

  const requiredMigrationsMatch = verifier.match(/const requiredMigrations = \[([\s\S]*?)\n\];/);
  assert.ok(requiredMigrationsMatch, "readiness verifier must declare its required migration list");
  assert.match(requiredMigrationsMatch[1], /071_supabase_sportsbook_reinstatements_rls\.sql/);
  assert.match(requiredMigrationsMatch[1], /072_supabase_function_search_path_hardening\.sql/);
  assert.match(reinstatementRls, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(reinstatementRls, /sportsbook_internal_exposure_reinstatements_service_role/);
  assert.match(searchPathHardening, /SET search_path = pg_catalog, public, pg_temp/i);
});
