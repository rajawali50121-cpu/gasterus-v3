import test from "node:test";
import assert from "node:assert/strict";
import {
  isExpectedPrematchTransition,
  sanitizeErrorMessage
} from "../src/sportsbook-next/internal-model-publish-errors.js";

test("event leaving prematch is classified as a safe market skip",()=>{
  assert.equal(isExpectedPrematchTransition({code:"INTERNAL_EVENT_NOT_PREMATCH"}),true);
  assert.equal(isExpectedPrematchTransition({code:"INTERNAL_BETSTOP_ACTIVE"}),false);
  assert.equal(isExpectedPrematchTransition(new Error("database timeout")),false);
});

test("error sanitization removes line breaks without stripping message characters",()=>{
  assert.equal(sanitizeErrorMessage("connection timeout\r\nretry"),"connection timeout retry");
});
