import { createHash } from "node:crypto";

export const SPORTRADAR_QUOTA_ACCOUNT_KEYS = Object.freeze({
  soccerV4Provider: "sportradar:soccer-v4:provider",
  regularV1Provider: "sportradar:regular-v1:provider",
  regularV1Managed: "sportradar:regular-v1:managed",
  regularV1Worker: "sportradar:regular-v1:worker"
});

export function createQuotaIdempotencyKey(product, cycleId, requestUrl) {
  if (typeof product !== "string" || !product.trim() ||
      typeof cycleId !== "string" || !cycleId.trim() ||
      typeof requestUrl !== "string" || !requestUrl.trim()) {
    throw new TypeError("SPORTRADAR_QUOTA_REQUEST_IDENTITY_INVALID");
  }
  const digest = createHash("sha256")
    .update(product + "\n" + cycleId + "\nGET\n" + requestUrl)
    .digest("hex");
  return product.toLowerCase() + ":" + digest;
}

function quotaBoundaryError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function createQuotaLedgerHooks({
  ledger,
  budgets,
  purposeDefault = "routine",
  waitForSlot = async () => {}
}) {
  if (!ledger || typeof ledger.reserve !== "function" ||
      typeof ledger.markOutcome !== "function" ||
      !Array.isArray(budgets) || budgets.length < 1 || budgets.length > 3 ||
      typeof waitForSlot !== "function") {
    throw new TypeError("SPORTRADAR_QUOTA_LEDGER_HOOKS_INVALID");
  }

  return Object.freeze({
    beforeRequest: async (signal, request = {}) => {
      signal?.throwIfAborted();
      await waitForSlot(signal);
      signal?.throwIfAborted();
      if (typeof request.idempotencyKey !== "string" || request.idempotencyKey.length < 8) {
        throw quotaBoundaryError("SPORTRADAR_QUOTA_IDEMPOTENCY_KEY_REQUIRED");
      }
      const reservation = await ledger.reserve({
        budgets,
        idempotencyKey: request.idempotencyKey,
        purpose: request.purpose || purposeDefault,
        callsReserved: 1
      });
      if (reservation.duplicate) {
        throw quotaBoundaryError("SPORTRADAR_QUOTA_DUPLICATE_REQUEST");
      }
      const reservationIds = reservation.reservations.map(row => row.id);
      if (reservationIds.length !== budgets.length || reservationIds.some(id => typeof id !== "string")) {
        throw quotaBoundaryError("SPORTRADAR_QUOTA_RESERVATION_INVALID");
      }
      return Object.freeze({ reservationIds });
    },
    onOutcome: async ({ reservation, status, httpStatus = null } = {}) => {
      if (!reservation || !Array.isArray(reservation.reservationIds)) {
        throw quotaBoundaryError("SPORTRADAR_QUOTA_RESERVATION_REQUIRED_FOR_OUTCOME");
      }
      return ledger.markOutcome({
        reservationIds: reservation.reservationIds,
        status,
        httpStatus
      });
    }
  });
}
