const BLOCKED_REAL_MONEY_JURISDICTIONS = new Set(["ID", "INDONESIA"]);

export function evaluateSportsbookRealMoneyLegalGate(env = {}) {
  const jurisdiction = String(env.SPORTSBOOK_TARGET_JURISDICTION || "").trim().toUpperCase();
  if (!jurisdiction) {
    return { allowed: false, jurisdiction: null, reason: "SPORTSBOOK_LEGAL_JURISDICTION_UNSET" };
  }
  if (BLOCKED_REAL_MONEY_JURISDICTIONS.has(jurisdiction)) {
    return { allowed: false, jurisdiction, reason: "SPORTSBOOK_REAL_MONEY_JURISDICTION_PROHIBITED" };
  }
  const approved = String(env.SPORTSBOOK_REAL_MONEY_LEGAL_APPROVED || "").trim().toLowerCase() === "true";
  const approvalReference = String(env.SPORTSBOOK_LEGAL_APPROVAL_REFERENCE || "").trim();
  if (!approved || !approvalReference) {
    return { allowed: false, jurisdiction, reason: "SPORTSBOOK_LEGAL_COUNSEL_APPROVAL_REQUIRED" };
  }
  return { allowed: true, jurisdiction, reason: null };
}
