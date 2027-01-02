# GASTERUS Go-Live Decision

**Decision date:** 2026-12-27  
**Scope:** Any deployment accessible to users in Indonesia  
**Decision:** **NON-MONEY / ENTERTAINMENT MODE ONLY — REAL-MONEY SPORTS BETTING IS NO-GO**

## Legal gate

Indonesia's official legal materials state that gambling is prohibited. The official text of Law No. 1 of 2023 (KUHP), Articles 426–427, criminalizes offering/providing opportunities for gambling without authorization and participating in unauthorized gambling. Government Regulation No. 9 of 1981 explains that no form of gambling is to be licensed by central or regional government. The Ministry of Communication and Digital Affairs also describes online gambling as expressly prohibited.

Official references:
- Law No. 1 of 2023, KUHP, Articles 426–427: https://jdih.setneg.go.id/api/hukumproduk/pdf?f=Salinan+UU+Nomor+1+Tahun+2023.pdf&fl=P19578&l=uploads
- Government Regulation No. 9 of 1981, explanatory text: https://peraturan.bpk.go.id/Download/55659/PP%20NO%209%20TH%201981.pdf
- Ministry of Communication and Digital Affairs, legal review on online gambling: https://jdih.komdigi.go.id/dokumen-pembentukan-puu/unduh/69

This is an engineering release control, not a substitute for a formal legal opinion. No real-money sports betting, deposits, withdrawals, cash-equivalent credits, prize payouts, or real-money settlement may be offered to users in Indonesia. Do not enable `betAcceptanceEnabled` for real-money wagering in an Indonesia-facing deployment.

## Permitted go-live mode

GASTERUS may be exposed in Indonesia only as a non-money entertainment/simulation experience, subject to applicable product, consumer-protection, privacy, and electronic-system obligations:
- All play credits are fictional, non-purchasable, non-transferable, non-redeemable, and have no cash value.
- No deposit, withdrawal, cash-out, prize, or wallet-to-payment-provider flow is available.
- Clearly label the experience as simulation/entertainment; do not imply that simulated odds or balances are real funds or guaranteed outcomes.
- Real-money bet acceptance remains hard-disabled server-side; hiding controls in the UI is insufficient.
- GASTERUS_NON_MONEY_MODE defaults to true in production unless explicitly overridden. In this mode, the API blocks non-allowlisted mutations and hides payment/wallet/casino/wagering read endpoints, disables TOTO automatic settlement and the casino aggregator, and suppresses both the legacy settlement-queue worker and sportsbook settlement worker. Safe account, support, responsible-play, and read-only realtime operations remain available. Health checks do not require a settlement-worker heartbeat while that worker is intentionally disabled.
- Keep ledger, payment, deposit, withdrawal, and settlement pathways unavailable to this mode.
- Keep provider terms, data rights, and any commercial-use permissions independently verified before enabling any commercial feed.

## Release gates

| Gate | Decision |
|---|---|
| Indonesia real-money betting | **BLOCKED — legal gate** |
| Simulation/entertainment mode | Permitted only after technical isolation and product checks pass |
| `betAcceptanceEnabled` | Must remain `false` |
| Deposits / withdrawals / cash-equivalent value | Must remain unavailable |
| Production database / backup / restore | Not yet verified |
| Feed freshness / active markets | Not yet verified; stale odds must remain fail-closed |
| Production merge/deploy | Not authorized by this decision; require a separate production readiness review |

## Other jurisdictions

This decision does not establish that GASTERUS is licensed elsewhere. Any non-Indonesian real-money launch requires a documented target-country and subnational-jurisdiction analysis, valid operator and supplier licences, geofencing, age/KYC/AML controls, responsible-gambling controls, payment approvals, and local counsel sign-off before any real-money feature is enabled.

## Re-evaluation

Re-evaluate only when the target jurisdiction is explicitly documented and qualified local counsel confirms the applicable licensing route in writing. Until then, all production defaults must fail closed to non-money mode.
