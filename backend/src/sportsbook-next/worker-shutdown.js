export async function closeWorkerResources({
  closeRedis,
  closeDatabase,
  timeoutMs = 4_000
} = {}) {
  if (typeof closeRedis !== "function" ||
      typeof closeDatabase !== "function" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1) {
    throw new TypeError("WORKER_SHUTDOWN_INPUT_INVALID");
  }
  const startedAt = Date.now();
  let timeout;
  const result = await Promise.race([
    Promise.allSettled([closeRedis(), closeDatabase()])
      .then(results => ({ timedOut: false, results })),
    new Promise(resolve => {
      timeout = setTimeout(() => resolve({ timedOut: true, results: [] }), timeoutMs);
    })
  ]);
  if (timeout) clearTimeout(timeout);
  const failed = result.results.some(item => item.status === "rejected");
  return {
    timedOut: result.timedOut,
    failed,
    results: result.results,
    durationMs: Date.now() - startedAt
  };
}
