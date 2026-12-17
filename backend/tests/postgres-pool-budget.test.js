import test from "node:test";
import assert from "node:assert/strict";
import { resolvePgPoolMax } from "../src/postgres-pool-budget.js";

test("Supabase session-pooler per-process PostgreSQL pool is bounded", () => {
  assert.equal(resolvePgPoolMax(),2);
  assert.equal(resolvePgPoolMax(""),2);
  assert.equal(resolvePgPoolMax("1"),1);
  assert.equal(resolvePgPoolMax("2"),2);
  assert.equal(resolvePgPoolMax("15"),2);
  assert.throws(()=>resolvePgPoolMax("0"),/PG_POOL_MAX/);
  assert.throws(()=>resolvePgPoolMax("not-a-number"),/PG_POOL_MAX/);
});
