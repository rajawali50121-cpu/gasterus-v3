import test from "node:test";
import assert from "node:assert/strict";
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, getSupabasePgSslOptions } from "../src/postgres-ssl.js";

test("Supabase direct and session-pooler connection hosts require TLS by default", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://db.project-ref.supabase.co:5432/postgres", undefined), true);
  assert.equal(shouldUsePostgresSsl("postgresql://aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres", undefined), true);
});

test("local and non-Supabase PostgreSQL connections preserve explicit non-TLS defaults", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://localhost:5432/gasterus_test", undefined), false);
  assert.equal(shouldUsePostgresSsl("postgresql://postgres.railway.internal:5432/gasterus", undefined), false);
});

test("DATABASE_SSL explicit true or false overrides host detection", () => {
  assert.equal(shouldUsePostgresSsl("postgresql://db.project-ref.supabase.co/postgres", "false"), false);
  assert.equal(shouldUsePostgresSsl("postgresql://postgres.railway.internal/postgres", "true"), true);
});

test("invalid DATABASE_SSL override fails closed instead of silently disabling TLS", () => {
  assert.throws(
    () => shouldUsePostgresSsl("postgresql://postgres@db.project-ref.supabase.co/postgres", "sometimes"),
    /DATABASE_SSL must be a boolean value/
  );
});

test("Supabase database target accepts direct and session pooler connections on port 5432", () => {
  assert.equal(
    assertSupabaseSessionConnection("postgresql://db.project-ref.supabase.co:5432/postgres").mode,
    "direct"
  );
  assert.equal(
    assertSupabaseSessionConnection("postgresql://aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres").mode,
    "session-pooler"
  );
});

test("Supabase database target rejects transaction pooler port and non-Supabase hosts", () => {
  assert.throws(
    () => assertSupabaseSessionConnection("postgresql://aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres"),
    /transaction-mode pooler is incompatible/
  );
  assert.throws(
    () => assertSupabaseSessionConnection("postgresql://postgres.railway.internal:5432/gasterus"),
    /requires a Supabase direct or session-pooler hostname/
  );
  assert.throws(
    () => assertSupabaseSessionConnection("postgresql://db.project-ref.supabase.co:5432/postgres?sslmode=disable"),
    /must not request a non-verifying or optional TLS mode/
  );
});

test("Supabase session-pooler URL strips URL TLS overrides for explicit trusted-CA verification", () => {
  const normalized = new URL(normalizeSupabasePgConnectionString(
    "postgresql://postgres.project-ref@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=%2Ftmp%2Fprod-ca-2021.crt&uselibpqcompat=true",
    "supabase"
  ));
  assert.equal(normalized.port, "5432");
  for(const key of ["sslmode","uselibpqcompat","sslrootcert","sslcert","sslkey"]){
    assert.equal(normalized.searchParams.has(key),false);
  }
});

test("Supabase TLS requires a base64 PEM CA and enables certificate verification",()=>{
  assert.throws(()=>getSupabasePgSslOptions({}),/DATABASE_SSL_CA_CERT_BASE64_REQUIRED/);
  assert.throws(()=>getSupabasePgSslOptions({DATABASE_SSL_CA_CERT_BASE64:"not base64!"}),/DATABASE_SSL_CA_CERT_BASE64_INVALID/);
  assert.throws(()=>getSupabasePgSslOptions({
    DATABASE_SSL_CA_CERT_BASE64:Buffer.from("not a certificate").toString("base64")
  }),/DATABASE_SSL_CA_CERT_PEM_INVALID/);
  const ca=["-----BEGIN CERTIFICATE-----","QUJDREVGRw==","-----END CERTIFICATE-----"].join(String.fromCharCode(10));
  const ssl=getSupabasePgSslOptions({DATABASE_SSL_CA_CERT_BASE64:Buffer.from(ca).toString("base64")});
  assert.equal(ssl.ca,ca);
  assert.equal(ssl.rejectUnauthorized,true);
});

test("Supabase URL normalization rejects transaction-mode pooler", () => {
  assert.throws(
    () => normalizeSupabasePgConnectionString("postgresql://aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres", "supabase"),
    /transaction-mode pooler is incompatible/
  );
});
