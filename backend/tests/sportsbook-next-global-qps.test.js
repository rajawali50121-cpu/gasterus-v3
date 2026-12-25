import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { waitForSportradarRequestSlot, __qps } from "../src/sportsbook-next/quota.js";
import { waitForRegularV1Request } from "../src/sportsbook-next/regular-v1-quota.js";
import { waitForSoccerV4RequestSlot } from "../src/sportsbook-next/soccer-v4-quota.js";

test("retained Sportradar feeds reserve from the same distributed QPS keys", async () => {
  const calls = [];
  const redis = {
    eval: async (script, options) => {
      calls.push({ script, keys: options.keys, arguments: options.arguments });
      return 0;
    }
  };

  await waitForSportradarRequestSlot(redis);
  await waitForRegularV1Request(redis);
  await waitForSoccerV4RequestSlot(redis);

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.keys, [__qps.QPS_NEXT_KEY, __qps.QPS_COOLDOWN_KEY]);
    assert.equal(call.arguments[0], String(__qps.QPS_INTERVAL_MS));
    assert.equal(call.script, __qps.QPS_RESERVE_SCRIPT);
  }
});

test("shared Sportradar QPS wait aborts immediately during worker shutdown", async () => {
  const controller = new AbortController();
  const redis = { eval: async () => 10_000 };
  const waiting = waitForSportradarRequestSlot(redis, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, error => error.name === "AbortError");
});

test("every enabled provider client requires PostgreSQL quota hooks and shared cancellable QPS coordination", async () => {
  const paths = [
    "../src/sportsbook-next/regular-v1-worker.js",
    "../src/sportsbook-next/soccer-v4-worker.js",
    "../src/sportsbook-next/soccer-v4-fixture-worker.js"
  ];
  for (const path of paths) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(source, /signal:\s*(?:shutdown\.signal|shutdownController\.signal)/);
    assert.match(source, /requireQuota:\s*true/);
    assert.match(source, /createQuotaLedgerHooks/);
    assert.match(source, /waitForSlot:\s*signal\s*=>\s*waitFor(?:RegularV1Request|SoccerV4RequestSlot)\(redis,\s*\{\s*signal\s*\}\)/);
    assert.match(source, /onOutcome/);
  }
  const hooks = await readFile(new URL("../src/sportsbook-next/quota-ledger-client.js", import.meta.url), "utf8");
  assert.match(hooks, /await waitForSlot\(signal\)/);
  assert.match(hooks, /ledger\.reserve\(/);
  assert.match(hooks, /ledger\.markOutcome\(/);
});
