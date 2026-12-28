const MAX_BASELINE_AGE_MS = 78 * 60 * 60 * 1000;
const MIN_BASELINE_BOOKS = 2;
const MAX_MODEL_BASELINE_DELTA = 0.10;
const ALLOWED_MARKETS = new Set([
  "SOCCER_1X2_3WAY",
  "SOCCER_TOTALS_2WAY",
  "SOCCER_ASIAN_HANDICAP_2WAY"
]);

function validBaselineEvidence(evidence, expectedMarket, now) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  if (evidence.source !== "ODDS_COMPARISON_REGULAR_V1") return false;
  if (!/^sr:sport_event:\d+$/.test(String(evidence.providerEventId || ""))) return false;
  const marketCode = String(evidence.marketCode || "").toUpperCase();
  const periodCode = String(evidence.periodCode || "").toUpperCase();
  if (!ALLOWED_MARKETS.has(marketCode) || periodCode !== "FT") return false;
  if (expectedMarket && (
    evidence.providerEventId !== expectedMarket.providerEventId ||
    marketCode !== String(expectedMarket.marketCode || "").toUpperCase() ||
    periodCode !== String(expectedMarket.periodCode || "").toUpperCase() ||
    (evidence.lineValue == null ? null : Number(evidence.lineValue)) !==
      (expectedMarket.lineValue == null ? null : Number(expectedMarket.lineValue))
  )) return false;

  const sourceUpdatedAt = Date.parse(String(evidence.sourceUpdatedAt || ""));
  const validUntil = Date.parse(String(evidence.validUntil || ""));
  if (!Number.isFinite(sourceUpdatedAt) || sourceUpdatedAt > now + 60_000 ||
      sourceUpdatedAt < now - MAX_BASELINE_AGE_MS ||
      !Number.isFinite(validUntil) || validUntil <= now + 30_000 ||
      validUntil <= sourceUpdatedAt || validUntil - sourceUpdatedAt > MAX_BASELINE_AGE_MS + 60_000) {
    return false;
  }
  if (!Number.isSafeInteger(evidence.bookCount) || evidence.bookCount < MIN_BASELINE_BOOKS ||
      evidence.bookCount > 1000) return false;
  if (evidence.modelBlendBps !== 0) return false;
  if (!Array.isArray(evidence.providerMarketKeys) ||
      evidence.providerMarketKeys.length < 1 || evidence.providerMarketKeys.length > 50 ||
      evidence.providerMarketKeys.some(key => typeof key !== "string" || !key.length || key.length > 255) ||
      new Set(evidence.providerMarketKeys).size !== evidence.providerMarketKeys.length) return false;
  if (!Number.isFinite(evidence.maxProbabilityDelta) ||
      evidence.maxProbabilityDelta < 0 ||
      evidence.maxProbabilityDelta > MAX_MODEL_BASELINE_DELTA) return false;
  return true;
}

export function evaluateMarketPublicationGate({
  publicationEnabled = false,
  providerBaselineEvidence = null,
  expectedMarket = null,
  now = Date.now()
} = {}) {
  if (publicationEnabled !== true) {
    return { allowed: false, reason: "MARKET_PUBLICATION_FLAG_DISABLED" };
  }
  if (!Number.isFinite(now) || !validBaselineEvidence(providerBaselineEvidence, expectedMarket, now)) {
    return { allowed: false, reason: "VALIDATED_PRICING_EVIDENCE_UNAVAILABLE" };
  }
  return {
    allowed: true,
    evidence: "PROVIDER_BASELINE",
    bookCount: providerBaselineEvidence.bookCount,
    maxProbabilityDelta: providerBaselineEvidence.maxProbabilityDelta
  };
}
