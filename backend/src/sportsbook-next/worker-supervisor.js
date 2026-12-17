import { spawn } from "node:child_process";
import { logger } from "../logger.js";
import { isSportradarOddsEnabled } from "./config.js";

const specs = [
  { name: "odds-comparison-prematch-v2", path: "backend/src/sportsbook-next/worker.js", enabled: isSportradarOddsEnabled() },
  { name: "odds-comparison-regular-v1", path: "backend/src/sportsbook-next/regular-v1-worker.js", enabled: String(process.env.SPORTRADAR_REGULAR_ENABLED || "").toLowerCase() === "true" },
  { name: "soccer-v4-results", path: "backend/src/sportsbook-next/soccer-v4-worker.js", enabled: String(process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" },
  { name: "soccer-v4-fixtures-timeline", path: "backend/src/sportsbook-next/soccer-v4-fixture-worker.js", enabled: String(process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" },
  { name: "sportsbook-settlement", path: "backend/src/sportsbook-next/settlement-worker.js", enabled: String(process.env.SPORTSBOOK_SETTLEMENT_ENABLED || "").toLowerCase() === "true" },
  { name: "sportsbook-internal-model", path: "backend/src/sportsbook-next/internal-model-worker.js",
    enabled: String(process.env.SPORTSBOOK_INTERNAL_MODEL_ENABLED || process.env.SPORTRADAR_SOCCER_ENABLED || "").toLowerCase() === "true" }
];

const children = new Map();
const restartTimers = new Set();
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
    if (stopping) return;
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

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (idleTimer) clearInterval(idleTimer);
  logger.info("Sportsbook worker supervisor shutting down", { signal });
  for (const timer of restartTimers) clearTimeout(timer);
  restartTimers.clear();
  for (const child of children.values()) child.kill(signal);
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

for (const spec of specs) {
  if (spec.enabled) launch(spec);
  else logger.info("Sportsbook worker disabled by configuration", { worker: spec.name });
}

// A disabled feed must remain safely idle, not exit successfully with zero
// running replicas. This keeps the service observable while provider credentials,
// trial quota, and database readiness are being configured. No polling or bets
// are started by this keep-alive.
if (children.size === 0) {
  logger.info("Sportsbook worker supervisor idle; all workers are disabled");
  idleTimer = setInterval(() => {}, 60_000);
}
