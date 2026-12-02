import test from "node:test";
import assert from "node:assert/strict";
import { getSportradarCommercialApprovalBlocker } from "../src/sportsbook-next/betting-service.js";

const NOW = Date.parse("2026-12-02T04:00:00.000Z");

test("Trial wagering remains blocked without explicit written approval", () => {
  assert.equal(
    getSportradarCommercialApprovalBlocker({ SPORTRADAR_ACCESS_LEVEL: "trial" }, NOW),
    "SPORTRADAR_BETTING_COMMERCIAL_APPROVAL_REQUIRED"
  );
});

test("approval flag without a traceable approval reference remains blocked", () => {
  assert.equal(
    getSportradarCommercialApprovalBlocker({
      SPORTRADAR_BETTING_USE_APPROVED: "true",
      SPORTRADAR_BETTING_APPROVAL_REVIEWED_AT: "2026-12-02T03:00:00.000Z"
    }, NOW),
    "SPORTRADAR_BETTING_COMMERCIAL_APPROVAL_EVIDENCE_MISSING"
  );
});

test("approval with reference and review timestamp permits the legal gate", () => {
  assert.equal(
    getSportradarCommercialApprovalBlocker({
      SPORTRADAR_BETTING_USE_APPROVED: "true",
      SPORTRADAR_BETTING_APPROVAL_REFERENCE: "SRAD-APPROVAL-REF-001",
      SPORTRADAR_BETTING_APPROVAL_REVIEWED_AT: "2026-12-02T03:00:00.000Z"
    }, NOW),
    null
  );
});

test("future or invalid approval review timestamp remains blocked", () => {
  for (const reviewedAt of ["not-a-date", "2026-12-02T04:02:00.000Z"]) {
    assert.equal(
      getSportradarCommercialApprovalBlocker({
        SPORTRADAR_BETTING_USE_APPROVED: "true",
        SPORTRADAR_BETTING_APPROVAL_REFERENCE: "SRAD-APPROVAL-REF-001",
        SPORTRADAR_BETTING_APPROVAL_REVIEWED_AT: reviewedAt
      }, NOW),
      "SPORTRADAR_BETTING_COMMERCIAL_APPROVAL_REVIEW_DATE_INVALID"
    );
  }
});
