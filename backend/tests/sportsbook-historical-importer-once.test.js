import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { runHistoricalImportChild } from "../src/sportsbook-next/worker-supervisor.js";
import { isHistoricalImportStatusComplete } from "../src/sportsbook-next/historical-importer.js";

test("historical importer remains disabled by default", async () => {
  let spawned = false;
  const result = await runHistoricalImportChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(spawned, false);
});

test("one-shot importer holds worker startup when the 10-call cap leaves the EPL season incomplete", async () => {
  const child = new EventEmitter();
  const calls = [];
  const promise = runHistoricalImportChild({
    env: { SPORTSBOOK_HISTORICAL_IMPORT_ENABLED: "true" },
    spawnProcess(command, args, options) {
      calls.push({ command, args, stdio: options.stdio });
      queueMicrotask(() => child.emit("exit", 2, null));
      return child;
    },
    log: { error() {} }
  });
  await assert.rejects(promise, /SOCCER_V4_HISTORICAL_IMPORT_INCOMPLETE/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "backend/src/sportsbook-next/historical-importer.js");
  assert.equal(calls[0].stdio, "inherit");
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

test("historical import has a Redis one-shot guard, max 10 calls, and a 200-call reserve floor", async () => {
  const importer = await readFile(new URL("../src/sportsbook-next/historical-importer.js", import.meta.url), "utf8");
  assert.match(importer, /IMPORT_ATTEMPT_KEY/);
  assert.match(importer, /NX:\s*true,\s*EX:\s*30\s*\*\s*24\s*\*\s*60\s*\*\s*60/);
  assert.match(importer, /SPORTSBOOK_HISTORICAL_MAX_CALLS[\s\S]*1,\s*10/);
  assert.match(importer, /SPORTSBOOK_HISTORICAL_MIN_REMAINING[\s\S]*config\.resultsReserveCallsPer30Days/);
  assert.match(importer, /minimumRemaining !== config\.resultsReserveCallsPer30Days/);
  assert.match(importer, /parts[.]seasonId !== seasonId/);
  assert.match(importer, /date >= startDate && date <= endDate/);
  assert.match(importer, /eligibleEventIds/);
  assert.match(importer, /historical-import-attempt:epl-24-25-25-26:v2/);
  assert.match(importer, /getCompetitionSeasons/);
  assert.match(importer, /createQuotaLedgerHooks/);
  assert.match(importer, /\.\.\.quotaHooks/);
  assert.match(importer, /quotaHooks\.beforeRequest/);
  assert.doesNotMatch(importer, /reserveSoccerV4Call/);
});


test("one-shot import duplicate is complete only when every season and verified result was persisted", () => {
  const complete = {
    complete:true,seasonsRequested:1,seasonsCompleted:1,
    eventsReceived:120,verifiedResults:80,calls:4,maxCalls:10,minimumRemaining:200
  };
  assert.equal(isHistoricalImportStatusComplete(complete),true);
  assert.equal(isHistoricalImportStatusComplete({...complete,seasonsCompleted:9}),false);
  assert.equal(isHistoricalImportStatusComplete({...complete,eventsReceived:0}),false);
  assert.equal(isHistoricalImportStatusComplete({...complete,verifiedResults:0}),false);
  assert.equal(isHistoricalImportStatusComplete({...complete,minimumRemaining:199}),false);
  assert.equal(isHistoricalImportStatusComplete(null),false);
});
