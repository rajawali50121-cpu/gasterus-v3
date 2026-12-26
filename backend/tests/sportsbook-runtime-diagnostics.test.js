import test from "node:test";
import assert from "node:assert/strict";
import { parseRuntimeConnectionUrl } from "../src/sportsbook-next/runtime-diagnostics.js";

test("runtime URL parser exposes configured host and project-ref matches without URL credentials", () => {
  const connectionUrl = new URL(
    "postgresql://db.production.supabase.co:5432/postgres?sslmode=require"
  );
  connectionUrl.username = "postgres.productionref";
  connectionUrl.password = "hidden-value";
  const result = parseRuntimeConnectionUrl(
    connectionUrl.toString(),
    "db.production.supabase.co",
    "productionref"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "db.production.supabase.co",
    port: "5432",
    targetMatch: true,
    projectRefMatch: true
  });
  assert.equal(JSON.stringify(result).includes(connectionUrl.username), false);
  assert.equal(JSON.stringify(result).includes(connectionUrl.password), false);
  assert.equal(JSON.stringify(result).includes("/postgres"), false);
});

test("pooler username with a different configured project ref fails the boolean match", () => {
  const connectionUrl = new URL("postgresql://pooler.supabase.com:5432/postgres");
  connectionUrl.username = "postgres.differentref";
  const result = parseRuntimeConnectionUrl(
    connectionUrl.toString(),
    "pooler.supabase.com",
    "expectedref"
  );

  assert.equal(result.projectRefMatch, false);
  assert.equal(JSON.stringify(result).includes(connectionUrl.username), false);
});

test("runtime URL parser leaves optional target comparisons unset when not configured", () => {
  const result = parseRuntimeConnectionUrl("redis://redis.production.internal:6379/0");

  assert.deepEqual(result, {
    parsed: true,
    hostname: "redis.production.internal",
    port: "6379",
    targetMatch: null,
    projectRefMatch: null
  });
});

test("runtime URL parser reports a non-matching configured Redis target without leaking URL data", () => {
  const result = parseRuntimeConnectionUrl(
    "redis://another-host:6379/0",
    "redis.production.internal"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "another-host",
    port: "6379",
    targetMatch: false,
    projectRefMatch: null
  });
});

test("runtime URL parser fails closed for malformed or missing URLs", () => {
  assert.deepEqual(parseRuntimeConnectionUrl("not a URL", "redis.production.internal"), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: false,
    projectRefMatch: null
  });
  assert.deepEqual(parseRuntimeConnectionUrl(""), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: null,
    projectRefMatch: null
  });
});
