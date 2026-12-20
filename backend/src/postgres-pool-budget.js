const DEFAULT_MAX_PG_POOL_SIZE = 2;
const HARD_MAX_PG_POOL_SIZE = 2;

export function resolvePgPoolMax(raw = undefined) {
  const value = raw === undefined || raw === null || String(raw).trim() === ""
    ? DEFAULT_MAX_PG_POOL_SIZE
    : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("PG_POOL_MAX must be an integer between 1 and 100");
  }
  return Math.min(value, HARD_MAX_PG_POOL_SIZE);
}
