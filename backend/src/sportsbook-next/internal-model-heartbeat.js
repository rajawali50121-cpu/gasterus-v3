const STATUS_KEY = "sportsbook:internal-model:status:v1";
const HEARTBEAT_KEY = "sportsbook:internal-model:heartbeat:v1";
const HEARTBEAT_TTL_SECONDS = 15 * 60;

export async function writeInternalModelHeartbeat(redis, lastCycleStatus, {
  now = Date.now(),
  cycleInProgress = false
} = {}) {
  const inferredSuccessfulCycle = lastCycleStatus?.errorCode == null &&
    Number.isSafeInteger(lastCycleStatus?.published?.failed) &&
    lastCycleStatus.published.failed === 0;
  const lastCycleHealthy = lastCycleStatus?.lastCycleHealthy ??
    (lastCycleStatus?.healthy === true || inferredSuccessfulCycle);
  const healthy = lastCycleHealthy === true;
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

export function recoverInternalModelStatus(row) {
  const freshMarkets = Number(row?.fresh_markets);
  const completedAt = Date.parse(String(row?.last_updated_at || ""));
  if (!Number.isSafeInteger(freshMarkets) || freshMarkets < 1 || !Number.isFinite(completedAt)) {
    return null;
  }
  return {
    healthy: true,
    lastCycleHealthy: true,
    completedAt: new Date(completedAt).toISOString(),
    published: { markets: freshMarkets, failed: 0 },
    recoveredFromDatabase: true
  };
}
