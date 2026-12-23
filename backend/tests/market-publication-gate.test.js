import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMarketPublicationGate } from "../src/sportsbook-next/market-publication-gate.js";

test("market publication remains closed when its independent flag is absent", () => {
  assert.deepEqual(evaluateMarketPublicationGate({}), {
    allowed: false,
    reason: "MARKET_PUBLICATION_FLAG_DISABLED"
  });
  assert.equal(evaluateMarketPublicationGate({
    publicationEnabled: false,
    providerBaselineValidated: true,
    oosCalibrationPassed: true
  }).allowed, false);
});

test("market publication flag alone cannot bypass missing pricing evidence", () => {
  assert.deepEqual(evaluateMarketPublicationGate({
    publicationEnabled: true
  }), {
    allowed: false,
    reason: "VALIDATED_PRICING_EVIDENCE_UNAVAILABLE"
  });
});

test("validated provider baseline is an eligible evidence route only with publication enabled", () => {
  assert.deepEqual(evaluateMarketPublicationGate({
    publicationEnabled: true,
    providerBaselineValidated: true
  }), {
    allowed: true,
    evidence: "PROVIDER_BASELINE"
  });
});

test("approved OOS calibration is an eligible evidence route only with publication enabled", () => {
  assert.deepEqual(evaluateMarketPublicationGate({
    publicationEnabled: true,
    oosCalibrationPassed: true
  }), {
    allowed: true,
    evidence: "OOS_CALIBRATION"
  });
});

test("truthy non-boolean values cannot open publication", () => {
  assert.equal(evaluateMarketPublicationGate({
    publicationEnabled: "true",
    providerBaselineValidated: "true",
    oosCalibrationPassed: 1
  }).allowed, false);
});
