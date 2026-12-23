import test from "node:test";
import assert from "node:assert/strict";
import { parseRuntimeConnectionUrl } from "../src/sportsbook-next/runtime-diagnostics.js";

test("runtime URL parser exposes host metadata and project-ref match without username or password", () => {
  const connectionUrl = new URL(
    "postgresql://db.vuyoctyyrnctetkpbvyw.supabase.co:5432/postgres?sslmode=require"
  );
  connectionUrl.username = "postgres.vuyoctyyrnctetkpbvyw";
  connectionUrl.password = "hidden-value";
  const result = parseRuntimeConnectionUrl(
    connectionUrl.toString(),
    "db.vuyoctyyrnctetkpbvyw.supabase.co",
    "vuyoctyyrnctetkpbvyw"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "db.vuyoctyyrnctetkpbvyw.supabase.co",
    port: "5432",
    targetMatch: true,
    projectRefMatch: true
  });
  assert.equal(JSON.stringify(result).includes(connectionUrl.username), false);
  assert.equal(JSON.stringify(result).includes(connectionUrl.password), false);
  assert.equal(JSON.stringify(result).includes("/postgres"), false);
});

test("pooler username with a different project ref fails the boolean match", () => {
  const connectionUrl = new URL("postgresql://pooler.supabase.com:5432/postgres");
  connectionUrl.username = "postgres.differentprojectref";
  const result = parseRuntimeConnectionUrl(
    connectionUrl.toString(),
    "pooler.supabase.com",
    "vuyoctyyrnctetkpbvyw"
  );

  assert.equal(result.projectRefMatch, false);
  assert.equal(JSON.stringify(result).includes(connectionUrl.username), false);
});

test("runtime URL parser reports a non-matching Redis target without leaking URL data", () => {
  const result = parseRuntimeConnectionUrl(
    "redis://another-host:6379/0",
    "redis.railway.internal"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "another-host",
    port: "6379",
    targetMatch: false,
    projectRefMatch: false
  });
});

test("runtime URL parser fails closed for malformed or missing URLs", () => {
  assert.deepEqual(parseRuntimeConnectionUrl("not a URL", "redis.railway.internal"), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: false,
    projectRefMatch: false
  });
  assert.deepEqual(parseRuntimeConnectionUrl("", "redis.railway.internal"), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: false,
    projectRefMatch: false
  });
});
