import { waitForSportradarRequestSlot, applySportradarRateLimitCooldown } from "./quota.js";
import { SPORTRADAR_QUOTA_ACCOUNT_KEYS } from "./quota-ledger-client.js";

export async function getRegularV1QuotaUsage(ledger) {
  if (!ledger || typeof ledger.getUsage !== "function") {
    throw new TypeError("REGULAR_V1_AUTHORITATIVE_QUOTA_LEDGER_REQUIRED");
  }
  const [provider, managed, worker] = await Promise.all([
    ledger.getUsage({ accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Provider }),
    ledger.getUsage({ accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Managed }),
    ledger.getUsage({ accountKey: SPORTRADAR_QUOTA_ACCOUNT_KEYS.regularV1Worker })
  ]);
  const available = provider.bootstrapped && managed.bootstrapped && worker.bootstrapped;
  return {
    bootstrapped: available,
    used: provider.usedCalls,
    remaining: provider.remaining,
    limit: provider.quotaLimit,
    managedUsed: managed.usedCalls,
    managedRemaining: managed.routineRemaining,
    managedLimit: managed.quotaLimit,
    workerUsed: worker.usedCalls,
    workerRemaining: worker.routineRemaining,
    workerLimit: worker.quotaLimit
  };
}

export async function waitForRegularV1Request(redis, options) {
  return waitForSportradarRequestSlot(redis, options);
}

export async function applyRegularV1RateLimitCooldown(redis, retryAfter) {
  return applySportradarRateLimitCooldown(redis, retryAfter);
}
