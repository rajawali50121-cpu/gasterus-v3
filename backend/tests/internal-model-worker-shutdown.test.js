import test from "node:test";
import assert from "node:assert/strict";
import { closeWorkerResources } from "../src/sportsbook-next/worker-shutdown.js";

test("worker resource shutdown waits for Redis and PostgreSQL to close", async () => {
  const closed = [];
  const result = await closeWorkerResources({
    closeRedis: async () => { closed.push("redis"); },
    closeDatabase: async () => { closed.push("database"); },
    timeoutMs: 100
  });
  assert.deepEqual(new Set(closed), new Set(["redis", "database"]));
  assert.equal(result.timedOut, false);
  assert.equal(result.failed, false);
});

test("worker resource shutdown reports a stalled close within its deadline", async () => {
  const result = await closeWorkerResources({
    closeRedis: () => new Promise(() => {}),
    closeDatabase: async () => {},
    timeoutMs: 10
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.failed, false);
});

test("worker resource shutdown reports a failed close", async () => {
  const result = await closeWorkerResources({
    closeRedis: async () => { throw new Error("redis close failed"); },
    closeDatabase: async () => {},
    timeoutMs: 100
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.failed, true);
  assert.equal(result.results[0].status, "rejected");
});
