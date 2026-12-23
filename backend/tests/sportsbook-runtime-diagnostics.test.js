import test from "node:test";
import assert from "node:assert/strict";
import { parseRuntimeConnectionUrl } from "../src/sportsbook-next/runtime-diagnostics.js";

test("runtime URL parser exposes only hostname, port, parse status and target match", () => {
  const connectionUrl = new URL(
    "postgresql://db.vuyoctyyrnctetkpbvyw.supabase.co:5432/postgres?sslmode=require"
  );
  connectionUrl.username = "hidden-user";
  connectionUrl.password = "hidden-value";
  const result = parseRuntimeConnectionUrl(
    connectionUrl.toString(),
    "db.vuyoctyyrnctetkpbvyw.supabase.co"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "db.vuyoctyyrnctetkpbvyw.supabase.co",
    port: "5432",
    targetMatch: true
  });
  assert.equal(JSON.stringify(result).includes(connectionUrl.username), false);
  assert.equal(JSON.stringify(result).includes(connectionUrl.password), false);
  assert.equal(JSON.stringify(result).includes("/postgres"), false);
});

test("runtime URL parser reports a non-matching staging target without leaking URL data", () => {
  const result = parseRuntimeConnectionUrl(
    "redis://another-host:6379/0",
    "redis.railway.internal"
  );

  assert.deepEqual(result, {
    parsed: true,
    hostname: "another-host",
    port: "6379",
    targetMatch: false
  });
});

test("runtime URL parser fails closed for malformed or missing URLs", () => {
  assert.deepEqual(parseRuntimeConnectionUrl("not a URL", "redis.railway.internal"), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: false
  });
  assert.deepEqual(parseRuntimeConnectionUrl("", "redis.railway.internal"), {
    parsed: false,
    hostname: null,
    port: null,
    targetMatch: false
  });
});
