import { spawn } from "node:child_process";
import { logger } from "../logger.js";

const specs = [
  { name: "odds-comparison-regular-v1", path: "backend/src/sportsbook-next/regular-v1-worker.js", enabled: String(process.env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true" },
  { name: "soccer-v4-results", path: "backend/src/sportsbook-next/soccer-v4-worker.js", enabled: String(process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" },
  { name: "soccer-v4-fixtures-timeline", path: "backend/src/sportsbook-next/soccer-v4-fixture-worker.js", enabled: String(process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" },
  { name: "sportsbook-settlement", path: "backend/src/sportsbook-next/settlement-worker.js", enabled: String(process.env.SPORTSBOOK_SETTLEMENT_ENABLED || "").toLowerCase() === "true" },
  { name: "sportsbook-internal-model", path: "backend/src/sportsbook-next/internal-model-worker.js",
    enabled: String(process.env.SPORTSBOOK_INTERNAL_MODEL_ENABLED || process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" }
];

const children = new Map();
const restartTimers = new Set();
const SHUTDOWN_GRACE_MS = 12_000;
let stopping = false;
let idleTimer = null;

function launch(spec) {
  if (stopping || children.has(spec.name)) return;
  const child = spawn(process.execPath, [spec.path], { stdio: "inherit", env: process.env });
  children.set(spec.name, child);
  child.once("error", error => {
    logger.error("Sportsbook worker process error", { worker: spec.name, error: error.message });
  });
  child.once("exit", (code, signal) => {
    if (children.get(spec.name) === child) children.delete(spec.name);
    if (stopping) {
      logger.info("Sportsbook worker child exited during graceful shutdown", {
        worker: spec.name, code, signal
      });
      return;
    }
    logger.warn("Sportsbook worker process exited; restarting after cooldown", {
      worker: spec.name, code, signal, restartDelaySeconds: 60
    });
    const timer = setTimeout(() => {
      restartTimers.delete(timer);
      launch(spec);
    }, 60_000);
    restartTimers.add(timer);
  });
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (idleTimer) clearInterval(idleTimer);
  logger.info("Sportsbook worker supervisor shutting down", {
    signal, graceMs: SHUTDOWN_GRACE_MS, workerCount: children.size
  });
  for (const timer of restartTimers) clearTimeout(timer);
  restartTimers.clear();

  const activeChildren = [...children.entries()];
  for (const [, child] of activeChildren) child.kill(signal);

  const waitForExit = ([, child]) => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
  });
  let timeout;
  const graceful = await Promise.race([
    Promise.all(activeChildren.map(waitForExit)).then(() => true),
    new Promise(resolve => {
      timeout = setTimeout(() => resolve(false), SHUTDOWN_GRACE_MS);
    })
  ]);
  if (timeout) clearTimeout(timeout);

  if (graceful) {
    logger.info("Sportsbook worker supervisor drained all children", {
      workerCount: activeChildren.length, graceMs: SHUTDOWN_GRACE_MS
    });
    return;
  }

  const stuck = activeChildren.filter(([, child]) =>
    child.exitCode === null && child.signalCode === null
  );
  logger.error("Sportsbook worker shutdown grace period expired; forcing remaining children", {
    workerCount: stuck.length,
    workers: stuck.map(([name]) => name),
    graceMs: SHUTDOWN_GRACE_MS
  });
  for (const [, child] of stuck) child.kill("SIGKILL");
  await Promise.all(stuck.map(waitForExit));
}

process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
process.once("SIGINT", () => { void shutdown("SIGINT"); });

for (const spec of specs) {
  if (spec.enabled) launch(spec);
  else logger.info("Sportsbook worker disabled by configuration", { worker: spec.name });
}

// Keep the service observable when all optional workers are disabled.
if (children.size === 0) {
  logger.info("Sportsbook worker supervisor idle; all workers are disabled");
  idleTimer = setInterval(() => {}, 60_000);
}
