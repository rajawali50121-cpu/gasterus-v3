import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDefaultWorkerSpecs, createOneShotShutdown, createWorkerSupervisor, runHistoricalImportChild, runRegularV1OneShotChild, runOptionalRegularV1OneShotChild, runSoccerFixtureOneShotChild } from "../src/sportsbook-next/worker-supervisor.js";

class FakeChild extends EventEmitter {
  exitCode = null;
  signalCode = null;
  signals = [];
  constructor({ graceful = true } = {}) {
    super();
    this.graceful = graceful;
  }
  kill(signal) {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.graceful) {
      setImmediate(() => {
        if (signal === "SIGKILL") this.signalCode = signal;
        else this.exitCode = 0;
        this.emit("close", this.exitCode, this.signalCode);
      });
    }
    return true;
  }
}

function makeHarness({ children, graceMs = 20, specs } = {}) {
  const logs = [];
  const timers = [];
  const clearedTimers = [];
  const intervals = [];
  const clearedIntervals = [];
  let spawnIndex = 0;
  const supervisor = createWorkerSupervisor({
    graceMs,
    specs: specs || children.map((_, index) => ({
      name: `worker-${index + 1}`, path: "worker.js", enabled: true
    })),
    spawnProcess: () => children[spawnIndex++],
    log: {
      info: (message, details) => logs.push({ level: "info", message, details }),
      warn: (message, details) => logs.push({ level: "warn", message, details }),
      error: (message, details) => logs.push({ level: "error", message, details })
    },
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      if (ms === graceMs) timer.native = setTimeout(fn, ms);
      return timer;
    },
    clearTimeoutFn: timer => {
      clearedTimers.push(timer);
      if (timer.native) clearTimeout(timer.native);
    },
    setIntervalFn: fn => {
      const timer = { fn };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: timer => clearedIntervals.push(timer)
  });
  return { supervisor, logs, timers, clearedTimers, intervals, clearedIntervals };
}

test("historical import remains disabled unless explicitly enabled", async () => {
  let spawned = false;
  const result = await runHistoricalImportChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(spawned, false);
});

test("historical import reports complete only after a successful child exit", async () => {
  const child = new EventEmitter();
  const promise = runHistoricalImportChild({
    env: { SPORTSBOOK_HISTORICAL_IMPORT_ENABLED: "true" },
    spawnProcess(_command, args, options) {
      assert.deepEqual(args, ["backend/src/sportsbook-next/historical-importer.js"]);
      assert.equal(options.stdio, "inherit");
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }
  });
  assert.deepEqual(await promise, { ran: true, complete: true });
});

test("incomplete historical import blocks worker startup", async () => {
  const child = new EventEmitter();
  const promise = runHistoricalImportChild({
    env: { SPORTSBOOK_HISTORICAL_IMPORT_ENABLED: "true" },
    spawnProcess() {
      queueMicrotask(() => child.emit("exit", 2, null));
      return child;
    },
    log: { error() {} }
  });
  await assert.rejects(promise, error =>
    error.code === "SOCCER_V4_HISTORICAL_IMPORT_INCOMPLETE"
  );
});

test("Regular v1 one-shot child remains disabled unless explicitly enabled", async () => {
  let spawned = false;
  const result = await runRegularV1OneShotChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped:true });
  assert.equal(spawned,false);
});

test("Regular v1 one-shot child runs exactly once and blocks startup on failure", async () => {
  const child = new EventEmitter();
  const calls = [];
  const promise = runRegularV1OneShotChild({
    env: { SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED:"true" },
    spawnProcess(_command,args,options) {
      calls.push({args,stdio:options.stdio});
      queueMicrotask(()=>child.emit("exit",0,null));
      return child;
    }
  });
  assert.deepEqual(await promise,{ran:true,complete:true,oneShot:true});
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].args,[
    "backend/src/sportsbook-next/regular-v1-worker.js","--one-shot"
  ]);
  assert.equal(calls[0].stdio,"inherit");
});

test("optional Regular v1 one-shot failure degrades comparison only and does not block startup", async () => {
  const child = new EventEmitter();
  const warnings = [];
  const resultPromise = runOptionalRegularV1OneShotChild({
    env: { SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED: "true" },
    spawnProcess() {
      queueMicrotask(() => child.emit("exit", 1, null));
      return child;
    },
    log: { warn: (message, details) => warnings.push({ message, details }) }
  });
  assert.deepEqual(await resultPromise, {
    ran: true, complete: false, oneShot: true, degraded: true,
    errorCode: "REGULAR_V1_ONE_SHOT_CHILD_FAILED"
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].details.regularV1MarketsAvailable, false);
});

test("SIGTERM is forwarded to a running one-shot child", async () => {
  const child = new FakeChild({ graceful: true });
  const exitCodes = [];
  const oneShot = createOneShotShutdown({
    graceMs: 50,
    setExitCode: code => exitCodes.push(code)
  });
  oneShot.registerOneShot("historical-import", child);

  const result = await oneShot.shutdown("SIGTERM");

  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(result.graceful, true);
  assert.deepEqual(exitCodes, []);
});

test("one-shot child forced SIGKILL sets a non-zero exit code", async () => {
  const child = new FakeChild({ graceful: false });
  const exitCodes = [];
  const oneShot = createOneShotShutdown({
    graceMs: 10,
    setExitCode: code => exitCodes.push(code)
  });
  oneShot.registerOneShot("historical-import", child);

  const result = await oneShot.shutdown("SIGTERM");

  assert.equal(result.graceful, false);
  assert.deepEqual(result.forcedWorkers, ["historical-import"]);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(exitCodes, [1]);
});

test("optional Regular v1 one-shot preserves the successful result", async () => {
  const child = new EventEmitter();
  const resultPromise = runOptionalRegularV1OneShotChild({
    env: { SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED: "true" },
    spawnProcess() {
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }
  });
  assert.deepEqual(await resultPromise, { ran: true, complete: true, oneShot: true });
});

test("Regular v1 one-shot flag never enables the recurring Regular v1 worker", () => {
  const specs = createDefaultWorkerSpecs({
    SPORTRADAR_REGULAR_ENABLED:"true",
    SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED:"true"
  });
  assert.equal(specs.find(item=>item.name==="odds-comparison-regular-v1").enabled,false);
});

test("Soccer fixture one-shot remains disabled unless explicitly enabled", async () => {
  let spawned = false;
  const result = await runSoccerFixtureOneShotChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(spawned, false);
});

test("Soccer fixture one-shot requires a date and unique run ID", async () => {
  await assert.rejects(
    runSoccerFixtureOneShotChild({
      env: { SPORTRADAR_SOCCER_FIXTURE_ONESHOT_ENABLED: "true" },
      spawnProcess() { throw new Error("must not spawn"); }
    }),
    /SOCCER_V4_FIXTURE_ONE_SHOT_CONFIG_INVALID/
  );
});

test("Soccer fixture one-shot runs only the dedicated schedule worker with Soccer enabled in the child", async () => {
  const child = new EventEmitter();
  let captured;
  const promise = runSoccerFixtureOneShotChild({
    env: {
      SPORTRADAR_SOCCER_FIXTURE_ONESHOT_ENABLED: "true",
      SPORTRADAR_SOCCER_ENABLED: "false",
      SPORTRADAR_SOCCER_FIXTURE_FORCE_DATE: "2026-12-26",
      SPORTRADAR_SOCCER_FIXTURE_FORCE_RUN_ID: "approved-refresh-20261226"
    },
    spawnProcess(_command, args, options) {
      captured = { args, stdio: options.stdio, enabled: options.env.SPORTRADAR_SOCCER_ENABLED };
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }
  });
  assert.deepEqual(await promise, {
    ran: true, complete: true, oneShot: true,
    date: "2026-12-26", runId: "approved-refresh-20261226"
  });
  assert.deepEqual(captured.args, [
    "backend/src/sportsbook-next/soccer-v4-fixture-worker.js", "--one-shot"
  ]);
  assert.equal(captured.stdio, "inherit");
  assert.equal(captured.enabled, "true");
});

test("gracefully drains every child and records close after stdio shutdown", async () => {
  const harness = makeHarness({ children: [new FakeChild(), new FakeChild()] });
  harness.supervisor.start();
  const result = await harness.supervisor.shutdown("SIGTERM");
  assert.deepEqual(result, { graceful: true, workerCount: 2 });
  assert.ok(harness.logs.some(item => item.message === "Sportsbook worker supervisor drained all children"));
  assert.equal(harness.logs.filter(item => item.message === "Sportsbook worker child exited during graceful shutdown").length, 2);
});

test("force-kills only children that exceed the configured grace period", async () => {
  const graceful = new FakeChild({ graceful: true });
  const stuck = new FakeChild({ graceful: false });
  const harness = makeHarness({ children: [graceful, stuck], graceMs: 10 });
  harness.supervisor.start();
  const result = await harness.supervisor.shutdown("SIGTERM");
  assert.equal(result.graceful, false);
  assert.deepEqual(result.forcedWorkers, ["worker-2"]);
  assert.deepEqual(graceful.signals, ["SIGTERM"]);
  assert.deepEqual(stuck.signals, ["SIGTERM", "SIGKILL"]);
  const forceLog = harness.logs.find(item => item.message.includes("forcing remaining children"));
  assert.deepEqual(forceLog.details.workers, ["worker-2"]);
});

test("a duplicate shutdown signal does not signal children twice", async () => {
  const child = new FakeChild();
  const harness = makeHarness({ children: [child] });
  harness.supervisor.start();
  const first = harness.supervisor.shutdown("SIGTERM");
  const second = await harness.supervisor.shutdown("SIGINT");
  assert.equal(second.alreadyStopping, true);
  await first;
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("unexpected child exit schedules a restart and shutdown cancels it", async () => {
  const child = new FakeChild();
  const harness = makeHarness({ children: [child] });
  harness.supervisor.start();
  child.exitCode = 1;
  child.emit("close", 1, null);
  assert.equal(harness.supervisor.getState().pendingRestarts, 1);
  await harness.supervisor.shutdown("SIGTERM");
  assert.equal(harness.supervisor.getState().pendingRestarts, 0);
  assert.ok(harness.clearedTimers.some(timer => timer.ms === 60_000));
});

test("a child spawn error followed by close is accounted for during shutdown", async () => {
  const child = new FakeChild();
  const harness = makeHarness({ children: [child] });
  harness.supervisor.start();
  const shutdown = harness.supervisor.shutdown("SIGTERM");
  child.emit("error", new Error("simulated spawn failure"));
  child.emit("close", -2, null);
  const result = await shutdown;
  assert.equal(result.graceful, true);
  assert.ok(harness.logs.some(item => item.message === "Sportsbook worker process error"));
});

test("an idle supervisor clears its keepalive timer and exits cleanly", async () => {
  const harness = makeHarness({
    children: [],
    specs: [{ name: "disabled-worker", path: "worker.js", enabled: false }]
  });
  harness.supervisor.start();
  assert.equal(harness.intervals.length, 1);
  const result = await harness.supervisor.shutdown("SIGTERM");
  assert.equal(result.graceful, true);
  assert.equal(harness.clearedIntervals.length, 1);
});

test("a child closing during shutdown is not scheduled for restart", async () => {
  const child = new FakeChild();
  const harness = makeHarness({ children: [child] });
  harness.supervisor.start();
  await harness.supervisor.shutdown("SIGTERM");
  assert.equal(harness.supervisor.getState().pendingRestarts, 0);
  assert.equal(harness.timers.filter(timer => timer.ms === 60_000).length, 0);
});

test("SIGINT uses the same graceful drain contract as SIGTERM", async () => {
  const child = new FakeChild();
  const harness = makeHarness({ children: [child] });
  harness.supervisor.start();
  const result = await harness.supervisor.shutdown("SIGINT");
  assert.equal(result.graceful, true);
  assert.deepEqual(child.signals, ["SIGINT"]);
});


test("Soccer v4 ingestion flag does not enable the internal model worker", () => {
  const specs = createDefaultWorkerSpecs({ SPORTRADAR_SOCCER_ENABLED: "true" });
  const ingestionWorkers = specs.filter(item =>
    ["soccer-v4-results", "soccer-v4-fixtures-timeline"].includes(item.name)
  );
  const modelWorker = specs.find(item => item.name === "sportsbook-internal-model");
  assert.deepEqual(ingestionWorkers.map(item => item.enabled), [true, true]);
  assert.equal(modelWorker.enabled, false);
});

test("internal model worker requires its own exact true flag", () => {
  for (const value of [undefined, "", "false", "TRUE", "True", "1"]) {
    const specs = createDefaultWorkerSpecs({
      SPORTRADAR_SOCCER_ENABLED: "true",
      SPORTSBOOK_INTERNAL_MODEL_ENABLED: value
    });
    assert.equal(
      specs.find(item => item.name === "sportsbook-internal-model").enabled,
      false,
      `expected value ${String(value)} to remain disabled`
    );
  }
  const enabled = createDefaultWorkerSpecs({
    SPORTSBOOK_INTERNAL_MODEL_ENABLED: "true"
  });
  assert.equal(
    enabled.find(item => item.name === "sportsbook-internal-model").enabled,
    true
  );
});

test("all supervisor worker flags default closed and require exact true", () => {
  const specs = createDefaultWorkerSpecs({});
  assert.ok(specs.every(item => item.enabled === false));
  const mixedCase = createDefaultWorkerSpecs({
    SPORTRADAR_REGULAR_ENABLED: "TRUE",
    SPORTRADAR_SOCCER_ENABLED: "True",
    SPORTSBOOK_SETTLEMENT_ENABLED: "1"
  });
  assert.ok(mixedCase.every(item => item.enabled === false));
});
