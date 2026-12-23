export function evaluateMarketPublicationGate({
  publicationEnabled = false,
  providerBaselineValidated = false,
  oosCalibrationPassed = false
} = {}) {
  if (publicationEnabled !== true) {
    return { allowed: false, reason: "MARKET_PUBLICATION_FLAG_DISABLED" };
  }
  if (providerBaselineValidated !== true && oosCalibrationPassed !== true) {
    return { allowed: false, reason: "VALIDATED_PRICING_EVIDENCE_UNAVAILABLE" };
  }
  return {
    allowed: true,
    evidence: providerBaselineValidated === true ? "PROVIDER_BASELINE" : "OOS_CALIBRATION"
  };
}
