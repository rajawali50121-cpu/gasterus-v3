import test from "node:test";
import assert from "node:assert/strict";
import { shouldUsePostgresSsl } from "../src/postgres-ssl.js";

test("Supabase direct and session-pooler connection hosts require TLS by default", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://postgres:secret@db.project-ref.supabase.co:5432/postgres", undefined), true);
  assert.equal(shouldUsePostgresSsl("postgresql://postgres.project-ref:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres", undefined), true);
});

test("local and non-Supabase PostgreSQL connections preserve explicit non-TLS defaults", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://postgres:postgres@localhost:5432/gasterus_test", undefined), false);
  assert.equal(shouldUsePostgresSsl("postgresql://user:pass@postgres.railway.internal:5432/gasterus", undefined), false);
});

test("DATABASE_SSL explicit true or false overrides host detection", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://postgres@db.project-ref.supabase.co/postgres", "false"), false);
  assert.equal(shouldUsePostgresSsl("postgresql://postgres@postgres.railway.internal/postgres", "true"), true);
});

test("invalid DATABASE_SSL override fails closed instead of silently disabling TLS", () => {
  assert.throws(
    () => shouldUsePostgresSsl("postgresql://postgres@db.project-ref.supabase.co/postgres", "sometimes"),
    /DATABASE_SSL must be a boolean value/
  );
});
