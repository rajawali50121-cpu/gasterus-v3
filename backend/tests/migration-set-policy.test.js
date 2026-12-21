import test from "node:test";
import assert from "node:assert/strict";
import { findAppliedMigrationsWithoutSource } from "../migrations/migration-set-policy.js";

test("migration readiness detects applied versions whose SQL source is missing",()=>{
  assert.deepEqual(
    findAppliedMigrationsWithoutSource(
      ["001_platform.sql","070_sportsbook_settlement_contra_entries.sql","071_supabase_sportsbook_reinstatements_rls.sql"],
      ["001_platform.sql","063_sportsbook_settlement_contra_entries.sql","070_sportsbook_settlement_contra_entries.sql","071_supabase_sportsbook_reinstatements_rls.sql"]
    ),
    ["063_sportsbook_settlement_contra_entries.sql"]
  );
});

test("migration readiness accepts an exact source-to-history match",()=>{
  assert.deepEqual(
    findAppliedMigrationsWithoutSource(["001_platform.sql","002_wallet.sql"],["001_platform.sql","002_wallet.sql"]),
    []
  );
});
