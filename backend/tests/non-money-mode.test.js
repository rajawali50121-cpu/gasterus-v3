import test from "node:test";
import assert from "node:assert/strict";
import { shouldBlockNonMoneyModeMutation, shouldBlockNonMoneyModeRequest } from "../src/non-money-mode.js";
import { shouldStartSettlementQueueWorker, isSettlementWorkerRequired } from "../src/non-money-mode.js";
import { createDefaultWorkerSpecs } from "../src/sportsbook-next/worker-supervisor.js";

test("non-money mode blocks every money-moving route", () => {
  for (const [method, path] of [
    ["POST", "/api/member/qris/create-order"],
    ["POST", "/api/member/wallet-requests"],
    ["POST", "/api/member/sportsbook/v2/tickets"],
    ["POST", "/api/member/bets"],
    ["POST", "/api/member/casino/launch"],
    ["POST", "/api/member/casino/callback"],
    ["POST", "/api/payment/qris/notify"],
    ["POST", "/api/v1/payment-events/dana"],
    ["POST", "/api/owner/wallet-requests/123e4567-e89b-12d3-a456-426614174000/payout"],
    ["POST", "/api/owner/bets/settle"]
  ]) assert.equal(shouldBlockNonMoneyModeMutation(method, path), true, `${method} ${path}`);
});

test("non-money mode keeps account, support, safety and read-only realtime operations available", () => {
  for (const [method, path] of [
    ["POST", "/api/member/register"],
    ["POST", "/api/member/login"],
    ["POST", "/api/member/support-cases"],
    ["POST", "/api/member/responsible-play"],
    ["POST", "/api/sportsbook/ws-ticket"],
    ["POST", "/api/owner/login"],
    ["POST", "/api/owner/members/123e4567-e89b-12d3-a456-426614174000/kyc"],
    ["GET", "/api/member/qris/create-order"],
    ["GET", "/api/public/sportsbook/v2/events"]
  ]) assert.equal(shouldBlockNonMoneyModeMutation(method, path), false, `${method} ${path}`);
});

test("non-money mode disables legacy and sportsbook settlement workers", () => {
  assert.equal(shouldStartSettlementQueueWorker({ nonMoneyMode: true, enabled: true }), false);
  assert.equal(shouldStartSettlementQueueWorker({ nonMoneyMode: false, enabled: true }), true);
  const specs = createDefaultWorkerSpecs({
    GASTERUS_NON_MONEY_MODE: "true",
    SPORTSBOOK_SETTLEMENT_ENABLED: "true"
  });
  assert.equal(specs.find(spec => spec.name === "sportsbook-settlement").enabled, false);
});

test("non-money mode hides payment, wallet, casino and wagering read endpoints", () => {
  for (const path of [
    "/api/member/qris/config",
    "/api/member/deposit-config",
    "/api/member/wallet-ledger",
    "/api/member/wallet-requests",
    "/api/public/bank-status",
    "/api/member/casino/providers",
    "/api/member/lottery/markets",
    "/api/member/bets",
    "/api/member/sportsbook/v2/tickets"
  ]) assert.equal(shouldBlockNonMoneyModeRequest("GET", path), true, path);
  assert.equal(shouldBlockNonMoneyModeRequest("GET", "/api/public/sportsbook/v2/events"), false);
  assert.equal(shouldBlockNonMoneyModeRequest("GET", "/api/public/sportsbook/v2/live"), false);
});

test("settlement heartbeat is optional only in non-money mode", () => {
  assert.equal(isSettlementWorkerRequired(true), false);
  assert.equal(isSettlementWorkerRequired(false), true);
});
