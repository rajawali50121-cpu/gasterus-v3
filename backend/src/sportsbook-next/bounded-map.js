export async function mapWithConcurrency(items, concurrency, mapper, { shouldStop = () => false } = {}) {
  if (!Array.isArray(items) || !Number.isSafeInteger(concurrency) || concurrency < 1 ||
      typeof mapper !== "function" || typeof shouldStop !== "function") {
    throw new TypeError("BOUNDED_MAP_INPUT_INVALID");
  }
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!shouldStop()) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}
