const STATUS_KEY = "sportsbook:internal-model:status:v1";
const HEARTBEAT_KEY = "sportsbook:internal-model:heartbeat:v1";
const HEARTBEAT_TTL_SECONDS = 15 * 60;
const MAX_COMPLETED_CYCLE_AGE_MS = 12 * 60 * 1000;

export async function writeInternalModelHeartbeat(redis, lastCycleStatus, {
  now = Date.now(),
  cycleInProgress = false
} = {}) {
  const completedAt = Date.parse(String(lastCycleStatus?.completedAt || ""));
  const ageMs = now - completedAt;
  const completedRecently = Number.isFinite(completedAt) &&
    ageMs >= -60_000 && ageMs <= MAX_COMPLETED_CYCLE_AGE_MS;
  const inferredSuccessfulCycle = lastCycleStatus?.errorCode == null &&
    Number.isSafeInteger(lastCycleStatus?.published?.failed) &&
    lastCycleStatus.published.failed === 0;
  const lastCycleHealthy = lastCycleStatus?.lastCycleHealthy ??
    (lastCycleStatus?.healthy === true || inferredSuccessfulCycle);
  const healthy = lastCycleHealthy === true &&
    (cycleInProgress === true || completedRecently);
  const heartbeatAt = new Date(now).toISOString();
  const status = {
    ...(lastCycleStatus && typeof lastCycleStatus === "object" ? lastCycleStatus : {}),
    healthy,
    lastCycleHealthy: lastCycleHealthy === true,
    heartbeatAt,
    cycleInProgress: cycleInProgress === true
  };

  await redis.set(STATUS_KEY, JSON.stringify(status), { EX: HEARTBEAT_TTL_SECONDS });
  await redis.set(HEARTBEAT_KEY, heartbeatAt, { EX: HEARTBEAT_TTL_SECONDS });
  return status;
}
