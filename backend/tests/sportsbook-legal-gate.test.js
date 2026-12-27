import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSportsbookRealMoneyLegalGate } from "../src/sportsbook-next/legal-gate.js";

test("real-money legal gate fails closed when jurisdiction is unset", () => {
  assert.deepEqual(evaluateSportsbookRealMoneyLegalGate({}), {
    allowed: false, jurisdiction: null, reason: "SPORTSBOOK_LEGAL_JURISDICTION_UNSET"
  });
});

test("Indonesia is blocked even if an approval flag is accidentally enabled", () => {
  const result = evaluateSportsbookRealMoneyLegalGate({
    SPORTSBOOK_TARGET_JURISDICTION: "ID",
    SPORTSBOOK_REAL_MONEY_LEGAL_APPROVED: "true",
    SPORTSBOOK_LEGAL_APPROVAL_REFERENCE: "invalid-test-reference"
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "SPORTSBOOK_REAL_MONEY_JURISDICTION_PROHIBITED");
});

test("other jurisdictions require explicit written-counsel approval reference", () => {
  assert.equal(evaluateSportsbookRealMoneyLegalGate({
    SPORTSBOOK_TARGET_JURISDICTION: "SG",
    SPORTSBOOK_REAL_MONEY_LEGAL_APPROVED: "true"
  }).allowed, false);
  assert.deepEqual(evaluateSportsbookRealMoneyLegalGate({
    SPORTSBOOK_TARGET_JURISDICTION: "SG",
    SPORTSBOOK_REAL_MONEY_LEGAL_APPROVED: "true",
    SPORTSBOOK_LEGAL_APPROVAL_REFERENCE: "counsel-opinion-2026-001"
  }), { allowed: true, jurisdiction: "SG", reason: null });
});
