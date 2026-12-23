import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase } from "../db.js";
import { logger } from "../logger.js";
import { previewInternalModelReplay, replayInternalModelRatings } from "./internal-model-replay.js";

const MODEL_LOCK_KEY = "sportsbook:internal-model:lock:v4";
const REPLAY_APPLIED_KEY = "sportsbook:internal-model:elo-replay-applied:v1";
const LEASE_TTL_MS = 30 * 60 * 1000;

async function main() {
  const enabled = String(process.env.SPORTSBOOK_INTERNAL_ELO_REPLAY_ENABLED || "").toLowerCase() === "true";
  if (!enabled) throw new Error("INTERNAL_ELO_REPLAY_DISABLED");
  const apply = process.argv.includes("--apply");
  if (apply && (
      String(process.env.SPORTSBOOK_INTERNAL_ELO_REPLAY_CONFIRM_STAGING || "").toLowerCase() !== "true" ||
      String(process.env.SPORTSBOOK_INTERNAL_ELO_REPLAY_TARGET || "").toLowerCase() !== "staging" ||
      String(process.env.DATABASE_PROVIDER || "").toLowerCase() !== "supabase"
  )) {
    throw new Error("INTERNAL_ELO_REPLAY_STAGING_CONFIRMATION_REQUIRED");
  }

  await connectRedis();
  const token = randomUUID();
  const locked = await redis.set(MODEL_LOCK_KEY, token, { NX: true, PX: LEASE_TTL_MS });
  if (!locked) throw new Error("INTERNAL_MODEL_WORKER_LOCKED");

  const renew = setInterval(() => {
    redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end", {
      keys: [MODEL_LOCK_KEY], arguments: [token, String(LEASE_TTL_MS)]
    }).catch(() => {});
  }, 60_000);
  renew.unref?.();

  try {
    const preview = await previewInternalModelReplay();
    logger.info("Internal Elo replay preview", {
      sourceRows: preview.sourceRows,
      matchesProcessed: preview.matchesProcessed,
      teams: preview.teams,
      skipped: preview.skipped?.length || 0,
      firstScheduledAt: preview.firstScheduledAt,
      lastScheduledAt: preview.lastScheduledAt
    });
    if (!preview.matchesProcessed || preview.skipped?.length) {
      const error = new Error("INTERNAL_ELO_REPLAY_PREVIEW_INCOMPLETE");
      error.code = error.message;
      error.sourceRows = preview.sourceRows;
      error.matchesProcessed = preview.matchesProcessed;
      error.skipped = preview.skipped?.length || 0;
      throw error;
    }
    if (!apply) {
      logger.info("Internal Elo replay dry-run completed; no database rows changed");
      return;
    }
    if (await redis.get(REPLAY_APPLIED_KEY)) {
      logger.info("Internal Elo replay already applied; duplicate execution skipped");
      return;
    }
    const result = await replayInternalModelRatings();
    await redis.set(REPLAY_APPLIED_KEY, JSON.stringify({
      ...result, appliedAt: new Date().toISOString()
    }), { EX: 30 * 24 * 60 * 60 });
    logger.info("Internal Elo ratings rebuilt chronologically; MODEL markets suspended pending republish", result);
  } finally {
    clearInterval(renew);
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", {
      keys: [MODEL_LOCK_KEY], arguments: [token]
    }).catch(() => {});
  }
}

const isMainModule = process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMainModule) {
  main().catch(error => {
    logger.error("Internal Elo replay stopped safely", {
      code: error?.code || error?.message || "INTERNAL_ELO_REPLAY_FAILED",
      sourceRows: error?.sourceRows,
      matchesProcessed: error?.matchesProcessed,
      skipped: error?.skipped
    });
    process.exitCode = 1;
  }).finally(async () => {
    await closeRedis().catch(() => {});
    await closeDatabase().catch(() => {});
  });
}
