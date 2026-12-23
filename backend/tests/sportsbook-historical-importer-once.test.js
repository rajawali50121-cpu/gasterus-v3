import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { runHistoricalImportChild } from "../src/sportsbook-next/worker-supervisor.js";

test("historical importer remains disabled by default", async () => {
  let spawned = false;
  const result = await runHistoricalImportChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(spawned, false);
});

test("one-shot importer accepts the bounded 50-call completion state without restarting workers", async () => {
  const child = new EventEmitter();
  const calls = [];
  const promise = runHistoricalImportChild({
    env: { SPORTSBOOK_HISTORICAL_IMPORT_ENABLED: "true" },
    spawnProcess(command, args, options) {
      calls.push({ command, args, stdio: options.stdio });
      queueMicrotask(() => child.emit("exit", 2, null));
      return child;
    },
    log: { warn() {} }
  });
  const result = await promise;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "backend/src/sportsbook-next/historical-importer.js");
  assert.equal(calls[0].stdio, "inherit");
  assert.deepEqual(result, { ran: true, complete: false });
});

test("unexpected importer child exit holds worker startup", async () => {
  const child = new EventEmitter();
  const promise = runHistoricalImportChild({
    env: { SPORTSBOOK_HISTORICAL_IMPORT_ENABLED: "true" },
    spawnProcess() {
      queueMicrotask(() => child.emit("exit", 1, null));
      return child;
    }
  });
  await assert.rejects(promise, /SOCCER_V4_HISTORICAL_IMPORT_CHILD_FAILED/);
});

test("historical import has a Redis one-shot guard, max 50 calls, and a 200-call reserve floor", async () => {
  const importer = await readFile(new URL("../src/sportsbook-next/historical-importer.js", import.meta.url), "utf8");
  assert.match(importer, /IMPORT_ATTEMPT_KEY/);
  assert.match(importer, /NX:\s*true,\s*EX:\s*30\s*\*\s*24\s*\*\s*60\s*\*\s*60/);
  assert.match(importer, /SPORTSBOOK_HISTORICAL_MAX_CALLS[\s\S]*1,\s*50/);
  assert.match(importer, /SPORTSBOOK_HISTORICAL_MIN_REMAINING[\s\S]*200/);
});
