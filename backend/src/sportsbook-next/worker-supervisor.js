import { spawn as nodeSpawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logger as defaultLogger } from "../logger.js";
import { probeDatabaseRuntime, closeDatabase } from "../db.js";
import { emitSportsbookRuntimeDiagnostic } from "./runtime-diagnostics.js";

const DEFAULT_GRACE_MS = 12_000;

const isExplicitlyEnabled = (env, name) => env?.[name] === "true";
const isNonMoneyMode = env => String(env?.GASTERUS_NON_MONEY_MODE ?? ((env?.NODE_ENV === "production" || env?.RAILWAY_ENVIRONMENT_ID || env?.RAILWAY_DEPLOYMENT_ID) ? "true" : "false")).toLowerCase() === "true";

export function createDefaultWorkerSpecs(env = process.env) {
  const nonMoneyMode = isNonMoneyMode(env);
  return [
    { name: "odds-comparison-regular-v1", path: "backend/src/sportsbook-next/regular-v1-worker.js", enabled: isExplicitlyEnabled(env, "SPORTRADAR_REGULAR_ENABLED") && !isExplicitlyEnabled(env, "SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED") },
    { name: "soccer-v4-results", path: "backend/src/sportsbook-next/soccer-v4-worker.js", enabled: isExplicitlyEnabled(env, "SPORTRADAR_SOCCER_ENABLED") },
    { name: "soccer-v4-fixtures-timeline", path: "backend/src/sportsbook-next/soccer-v4-fixture-worker.js", enabled: isExplicitlyEnabled(env, "SPORTRADAR_SOCCER_ENABLED") },
    { name: "sportsbook-settlement", path: "backend/src/sportsbook-next/settlement-worker.js", enabled: !nonMoneyMode && isExplicitlyEnabled(env, "SPORTSBOOK_SETTLEMENT_ENABLED") },
    { name: "sportsbook-internal-model", path: "backend/src/sportsbook-next/internal-model-worker.js",
      enabled: isExplicitlyEnabled(env, "SPORTSBOOK_INTERNAL_MODEL_ENABLED") }
  ];
}

const defaultSpecs = createDefaultWorkerSpecs();

export async function runHistoricalImportChild({
  spawnProcess = nodeSpawn, env = process.env, log = defaultLogger
} = {}) {
  if (String(env.SPORTSBOOK_HISTORICAL_IMPORT_ENABLED || "").toLowerCase() !== "true") {
    return { skipped: true };
  }
  const child = spawnProcess(process.execPath, ["backend/src/sportsbook-next/historical-importer.js"], {
    stdio: "inherit", env
  });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.code === 0) return { ran: true, complete: true };
  if (result.code === 2) {
    const error = new Error("SOCCER_V4_HISTORICAL_IMPORT_INCOMPLETE");
    error.code = error.message;
    log.error("Soccer v4 historical import incomplete; worker startup held fail-closed");
    throw error;
  }
  throw new Error("SOCCER_V4_HISTORICAL_IMPORT_CHILD_FAILED");
}

export async function runInternalEloReplayChild({
  spawnProcess = nodeSpawn, env = process.env, log = defaultLogger
} = {}) {
  if (String(env.SPORTSBOOK_INTERNAL_ELO_REPLAY_ENABLED || "").toLowerCase() !== "true") {
    return { skipped: true };
  }
  const apply = String(env.SPORTSBOOK_INTERNAL_ELO_REPLAY_APPLY || "").toLowerCase() === "true";
  const args = ["backend/src/sportsbook-next/replay-internal-elo.js"];
  if (apply) args.push("--apply");
  const child = spawnProcess(process.execPath, args, { stdio: "inherit", env });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.code === 0) return { ran: true, apply };
  log.error("Chronological internal Elo replay child failed; worker startup held fail-closed", {
    code: "INTERNAL_ELO_REPLAY_CHILD_FAILED"
  });
  throw new Error("INTERNAL_ELO_REPLAY_CHILD_FAILED");
}

export async function runRegularV1OneShotChild({
  spawnProcess = nodeSpawn, env = process.env, log = defaultLogger
} = {}) {
  if (String(env.SPORTSBOOK_REGULAR_V1_ONESHOT_ENABLED || "").toLowerCase() !== "true") {
    return { skipped: true };
  }
  const child = spawnProcess(process.execPath, [
    "backend/src/sportsbook-next/regular-v1-worker.js", "--one-shot"
  ], { stdio: "inherit", env });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.code === 0) return { ran: true, complete: true, oneShot: true };
  log.error("Regular v1 one-shot refresh failed; worker startup held fail-closed", {
    code: "REGULAR_V1_ONE_SHOT_CHILD_FAILED"
  });
  throw new Error("REGULAR_V1_ONE_SHOT_CHILD_FAILED");
}

export async function runOptionalRegularV1OneShotChild(options = {}) {
  try {
    return await runRegularV1OneShotChild(options);
  } catch (error) {
    const log = options.log || defaultLogger;
    const errorCode = String(error?.code || "REGULAR_V1_ONE_SHOT_CHILD_FAILED").slice(0, 100);
    log.warn("Optional Regular v1 comparison refresh failed; independent sportsbook workers will continue", {
      code: "REGULAR_V1_ONE_SHOT_DEGRADED",
      errorCode,
      regularV1MarketsAvailable: false
    });
    return { ran: true, complete: false, oneShot: true, degraded: true, errorCode };
  }
}

export async function runSoccerFixtureOneShotChild({
  spawnProcess = nodeSpawn, env = process.env, log = defaultLogger
} = {}) {
  if (String(env.SPORTRADAR_SOCCER_FIXTURE_ONESHOT_ENABLED || "").toLowerCase() !== "true") {
    return { skipped: true };
  }
  const date = String(env.SPORTRADAR_SOCCER_FIXTURE_FORCE_DATE || "").trim();
  const runId = String(env.SPORTRADAR_SOCCER_FIXTURE_FORCE_RUN_ID || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/.test(runId)) {
    throw new Error("SOCCER_V4_FIXTURE_ONE_SHOT_CONFIG_INVALID");
  }
  const childEnv = { ...env, SPORTRADAR_SOCCER_ENABLED: "true" };
  const child = spawnProcess(process.execPath, [
    "backend/src/sportsbook-next/soccer-v4-fixture-worker.js", "--one-shot"
  ], { stdio: "inherit", env: childEnv });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.code === 0) return { ran: true, complete: true, oneShot: true, date, runId };
  log.error("Soccer v4 one-shot Daily Schedules refresh failed; worker startup held fail-closed", {
    code: "SOCCER_V4_FIXTURE_ONE_SHOT_FAILED", date, runId
  });
  throw new Error("SOCCER_V4_FIXTURE_ONE_SHOT_FAILED");
}

export async function runInternalModelBacktestChild({
  spawnProcess = nodeSpawn, env = process.env, log = defaultLogger
} = {}) {
  if (String(env.SPORTSBOOK_INTERNAL_MODEL_BACKTEST_ENABLED || "").toLowerCase() !== "true") {
    return { skipped: true };
  }
  const child = spawnProcess(process.execPath, [
    "backend/src/sportsbook-next/backtest-internal-soccer-model.js"
  ], { stdio: "inherit", env });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.code === 0) return { ran: true, readOnly: true };
  log.error("Internal Soccer model backtest failed; worker startup held fail-closed", {
    code: "INTERNAL_MODEL_BACKTEST_CHILD_FAILED"
  });
  throw new Error("INTERNAL_MODEL_BACKTEST_CHILD_FAILED");
}

const ONE_SHOT_GRACE_MS = 5_000;

export class OneShotSupervisor {
  constructor({ log = defaultLogger, graceMs = ONE_SHOT_GRACE_MS } = {}) {
    this.log = log;
    this.graceMs = graceMs;
    this.children = new Map();
    this.stopping = false;
    this.shutdownPromise = null;
  }

  register(name, child) {
    if (this.stopping) {
      try { child.kill("SIGTERM"); }
      catch (error) {
        this.log.error("One-shot signal delivery during shutdown failed", {
          worker: name, error: error.message
        });
      }
      return false;
    }
    this.children.set(name, child);
    return true;
  }

  unregister(name, child) {
    if (this.children.get(name) === child) this.children.delete(name);
  }

  isStopping() {
    return this.stopping;
  }

  async shutdown(signal = "SIGTERM") {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    const children = [...this.children.entries()];
    this.log.info("One-shot supervisor shutting down", {
      signal, childCount: children.length
    });
    for (const [name, child] of children) {
      try { child.kill(signal); }
      catch (error) {
        this.log.error("One-shot signal delivery failed", {
          worker: name, error: error.message
        });
      }
    }
    if (children.length === 0) {
      this.shutdownPromise = Promise.resolve({ graceful: true, forcedWorkers: [] });
      return this.shutdownPromise;
    }

    const exited = new Promise(resolve => {
      const check = () => {
        if (children.every(([, child]) =>
          child.exitCode !== null || child.signalCode !== null
        )) resolve(true);
      };
      for (const [, child] of children) child.once("close", check);
      check();
    });
    let timer;
    const timedOut = new Promise(resolve => {
      timer = setTimeout(() => resolve(false), this.graceMs);
    });
    const graceful = await Promise.race([exited, timedOut]);
    clearTimeout(timer);
    if (graceful) {
      this.log.info("One-shot supervisor drained all children");
      this.shutdownPromise = Promise.resolve({ graceful: true, forcedWorkers: [] });
      return this.shutdownPromise;
    }

    const stuck = children.filter(([, child]) =>
      child.exitCode === null && child.signalCode === null
    );
    this.log.error("One-shot supervisor grace expired; forcing children", {
      childCount: stuck.length, graceMs: this.graceMs
    });
    for (const [, child] of stuck) {
      try { child.kill("SIGKILL"); }
      catch (error) {
        this.log.error("One-shot force-kill delivery failed", { error: error.message });
      }
    }
    await Promise.all(stuck.map(([, child]) => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", resolve);
    })));
    this.shutdownPromise = Promise.resolve({
      graceful: false,
      forcedWorkers: stuck.map(([name]) => name)
    });
    return this.shutdownPromise;
  }
}

export function createOneShotShutdown({
  log = defaultLogger,
  graceMs = ONE_SHOT_GRACE_MS,
  setExitCode = code => { process.exitCode = code; }
} = {}) {
  const supervisor = new OneShotSupervisor({ log, graceMs });
  return {
    supervisor,
    isStopping: () => supervisor.isStopping(),
    registerOneShot: (name, child) => supervisor.register(name, child),
    unregisterOneShot: (name, child) => supervisor.unregister(name, child),
    async shutdown(signal = "SIGTERM") {
      const result = await supervisor.shutdown(signal);
      if (!result.graceful) setExitCode(1);
      return result;
    }
  };
}

export function createWorkerSupervisor({
  spawnProcess = nodeSpawn,
  log = defaultLogger,
  specs = defaultSpecs,
  graceMs = DEFAULT_GRACE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  const children = new Map();
  const restartTimers = new Set();
  let stopping = false;
  let started = false;
  let idleTimer = null;

  function launch(spec) {
    if (stopping || children.has(spec.name)) return;
    const child = spawnProcess(process.execPath, [spec.path], {
      stdio: "inherit", env: process.env
    });
    children.set(spec.name, child);
    child.once("error", error => {
      log.error("Sportsbook worker process error", {
        worker: spec.name, error: error.message
      });
    });
    // close fires after the child has exited and its stdio streams have closed.
    child.once("close", (code, signal) => {
      if (children.get(spec.name) === child) children.delete(spec.name);
      if (stopping) {
        log.info("Sportsbook worker child exited during graceful shutdown", {
          worker: spec.name, code, signal
        });
        return;
      }
      log.warn("Sportsbook worker process exited; restarting after cooldown", {
        worker: spec.name, code, signal, restartDelaySeconds: 60
      });
      const timer = setTimeoutFn(() => {
        restartTimers.delete(timer);
        launch(spec);
      }, 60_000);
      restartTimers.add(timer);
    });
  }

  function start() {
    if (stopping) return;
    if (started) return;
    started = true;
    for (const spec of specs) {
      if (spec.enabled) launch(spec);
      else log.info("Sportsbook worker disabled by configuration", { worker: spec.name });
    }
    if (children.size === 0) {
      log.info("Sportsbook worker supervisor idle; all workers are disabled");
      idleTimer = setIntervalFn(() => {}, 60_000);
    }
  }

  async function shutdown(signal = "SIGTERM") {
    if (stopping) return { graceful: true, alreadyStopping: true };
    stopping = true;
    if (idleTimer) clearIntervalFn(idleTimer);
    log.info("Sportsbook worker supervisor shutting down", {
      signal, graceMs, workerCount: children.size
    });
    for (const timer of restartTimers) clearTimeoutFn(timer);
    restartTimers.clear();

    const activeChildren = [...children.entries()];
    // Attach listeners before sending signals so a fast child cannot exit between
    // kill() and listener registration. close also covers spawn errors.
    const waitForClose = ([, child]) => new Promise(resolvePromise => {
      if (child.exitCode !== null || child.signalCode !== null) return resolvePromise();
      child.once("close", resolvePromise);
    });
    const closePromises = activeChildren.map(waitForClose);
    for (const [, child] of activeChildren) {
      try { child.kill(signal); }
      catch (error) {
        log.error("Sportsbook worker signal delivery failed", {
          error: error.message, signal
        });
      }
    }

    let timeout;
    const graceful = await Promise.race([
      Promise.all(closePromises).then(() => true),
      new Promise(resolvePromise => {
        timeout = setTimeoutFn(() => resolvePromise(false), graceMs);
      })
    ]);
    if (timeout) clearTimeoutFn(timeout);

    if (graceful) {
      log.info("Sportsbook worker supervisor drained all children", {
        workerCount: activeChildren.length, graceMs
      });
      return { graceful: true, workerCount: activeChildren.length };
    }

    const stuck = activeChildren.filter(([, child]) =>
      child.exitCode === null && child.signalCode === null
    );
    log.error("Sportsbook worker shutdown grace period expired; forcing remaining children", {
      workerCount: stuck.length,
      workers: stuck.map(([name]) => name),
      graceMs
    });
    const forceClosePromises = stuck.map(waitForClose);
    for (const [, child] of stuck) {
      try { child.kill("SIGKILL"); }
      catch (error) {
        log.error("Sportsbook worker force-kill delivery failed", { error: error.message });
      }
    }
    await Promise.all(forceClosePromises);
    return { graceful: false, forcedWorkers: stuck.map(([name]) => name) };
  }

  return {
    start,
    shutdown,
    getState: () => ({
      stopping, started, children: [...children.keys()],
      pendingRestarts: restartTimers.size
    })
  };
}

const isMainModule = process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMainModule) {
  const supervisor = createWorkerSupervisor();
  const oneShot = createOneShotShutdown();
  let shuttingDown = false;
  let currentOneShotName = "one-shot";

  const spawnTrackedOneShot = (command, args, options) => {
    const child = nodeSpawn(command, args, options);
    const name = currentOneShotName;
    oneShot.registerOneShot(name, child);
    child.once("close", () => oneShot.unregisterOneShot(name, child));
    return child;
  };

  const runOneShotStep = async (name, run) => {
    if (oneShot.isStopping()) return false;
    currentOneShotName = name;
    try {
      const result = await run({
        spawnProcess: spawnTrackedOneShot,
        env: process.env,
        log: defaultLogger
      });
      if (result?.ran) defaultLogger.info(`One-shot ${name} child completed`, result);
    } finally {
      currentOneShotName = "one-shot";
    }
    return !oneShot.isStopping();
  };

  const start = async () => {
    try {
      if (shuttingDown) return;
      await probeDatabaseRuntime("worker_staging");
      defaultLogger.info("Worker PostgreSQL runtime probe completed");
    } catch (error) {
      defaultLogger.warn("Worker PostgreSQL runtime probe unavailable", {
        code: error?.code || "WORKER_DATABASE_PROBE_FAILED"
      });
    } finally {
      try {
        await emitSportsbookRuntimeDiagnostic({ runtimeRole: "worker" });
      } catch {
        defaultLogger.warn("Sportsbook worker runtime diagnostic unavailable");
      }
      await closeDatabase().catch(() => {});
    }
    if (shuttingDown) return;
    try {
      const steps = [
        ["historical-import", options => runHistoricalImportChild(options)],
        ["internal-elo-replay", options => runInternalEloReplayChild(options)],
        ["internal-model-backtest", options => runInternalModelBacktestChild(options)],
        ["regular-v1-one-shot", options => runOptionalRegularV1OneShotChild(options)],
        ["soccer-fixture-one-shot", options => runSoccerFixtureOneShotChild(options)]
      ];
      for (const [name, run] of steps) {
        if (!await runOneShotStep(name, run)) return;
        if (shuttingDown) return;
      }
      if (shuttingDown) return;
      supervisor.start();
    } catch (error) {
      if (oneShot.isStopping() || shuttingDown) return;
      defaultLogger.error("One-shot sportsbook data preparation failed; worker startup held fail-closed", {
        code: error?.code || "SPORTSBOOK_DATA_PREPARATION_FAILED"
      });
      process.exitCode = 1;
    }
  };

  let shutdownPromise = null;
  const requestShutdown = (signal) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      try {
        const oneShotResult = await oneShot.shutdown(signal);
        const supervisorResult = await supervisor.shutdown(signal);
        if (!oneShotResult.graceful || !supervisorResult.graceful) {
          process.exitCode = 1;
        }
      } catch (error) {
        defaultLogger.error("Sportsbook worker shutdown failed", {
          error: error?.message || String(error)
        });
        process.exitCode = 1;
      }
    })();
    return shutdownPromise;
  };

  void start();
  process.once("SIGTERM", () => { void requestShutdown("SIGTERM"); });
  process.once("SIGINT", () => { void requestShutdown("SIGINT"); });
}
