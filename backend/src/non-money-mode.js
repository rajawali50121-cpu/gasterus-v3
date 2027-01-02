const SAFE_NON_MONEY_MUTATIONS = [
  /^\/api\/member\/(register|login|logout|forgot-password|reset-password)$/,
  /^\/api\/member\/rules\/accept$/,
  /^\/api\/member\/responsible-play$/,
  /^\/api\/member\/support-cases$/,
  /^\/api\/member\/notifications\/read-all$/,
  /^\/api\/member\/notifications\/[0-9a-f-]+\/read$/,
  /^\/api\/sportsbook\/ws-ticket$/,
  /^\/api\/owner\/(login|logout|password)$/,
  /^\/api\/owner\/support-cases\/[0-9a-f-]+$/,
  /^\/api\/owner\/members\/[0-9a-f-]+\/(kyc|responsible-play|profile|status|reset-password|revoke-sessions)$/,
  /^\/api\/owner\/risk-scan$/,
  /^\/api\/owner\/risk-alerts\/[0-9a-f-]+$/,
  /^\/api\/owner\/media\/authorize$/,
  /^\/api\/owner\/banners$/,
  /^\/api\/owner\/banners\/[0-9a-f-]+\/delete$/,
  /^\/api\/owner\/promotions$/,
  /^\/api\/owner\/promotions\/[0-9a-f-]+\/delete$/
];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function shouldBlockNonMoneyModeMutation(method, path) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  if (!MUTATING_METHODS.has(normalizedMethod)) return false;
  const normalizedPath = String(path || "");
  return !SAFE_NON_MONEY_MUTATIONS.some(pattern => pattern.test(normalizedPath));
}

export function shouldStartSettlementQueueWorker({ nonMoneyMode, enabled }) {
  return enabled === true && nonMoneyMode !== true;
}

export function isSettlementWorkerRequired(nonMoneyMode) {
  return nonMoneyMode !== true;
}

const NON_MONEY_READ_PATH = /(?:^|\/)(?:qris|deposit|withdrawals?|wallet|balance|payments?|transactions?|casino|lottery|bets?|betting|tickets|bank-status|withdrawal-ticker)(?:\/|$|-)/i;

export function shouldBlockNonMoneyModeRequest(method, path) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  const normalizedPath = String(path || "");
  if (normalizedMethod === "GET" || normalizedMethod === "HEAD") {
    return NON_MONEY_READ_PATH.test(normalizedPath);
  }
  return shouldBlockNonMoneyModeMutation(normalizedMethod, normalizedPath);
}
