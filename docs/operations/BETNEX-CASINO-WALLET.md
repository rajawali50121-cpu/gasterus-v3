# BetNex seamless wallet integration

## GASTERUS wallet contract

Casino game launches and all balance changes are handled server-side. The GASTERUS PostgreSQL ledger remains the authoritative member balance. A Betnex V1 callback is applied once within a PostgreSQL transaction using the scoped callback idempotency key; the wallet posts the net amount through the existing ledger transfer function.

- Bet: debit the member balance.
- Win: credit the member balance.
- Refund or correction: apply the signed callback amount.
- Duplicate serial: return the current balance without a second ledger transfer.
- Insufficient balance: persist a `REJECTED` callback outcome so a provider retry cannot become an accepted bet after a later top-up.
- Callback rejection or processing failure: return HTTP 200 with `handle: false` so Betnex can apply its documented retry handling.

## Betnex configuration

Configure only in an isolated Railway staging environment first. Never place secrets in source files or chat.

- `BETNEX_BASE_URL`: `http://livecasinoapi.betnex.co:8055/casino` for the documented test API; production is `https://livecasinoapi.betnex.co/casino`.
- `BETNEX_API_KEY`: private API key supplied by Betnex.
- `BETNEX_CALLBACK_KEY`: callback key supplied by Betnex (may be the same key only where Betnex confirms it).
- `BETNEX_USERNAME_PREFIX`: stable 2–3 character lowercase alphanumeric account prefix; default `gtr`. Do not change after member aliases have been registered.
- `BETNEX_CALLBACK_ALLOWED_IPS`: comma-separated exact Betnex callback source IPs supplied by Betnex. Configure the same allowlist at the edge.
- `BETNEX_REAL_MONEY_ENABLED=true` and `BETNEX_SEAMLESS_WALLET_PROTOCOL_VERIFIED=true`: enable only after the account's exact callback version, encryption requirements, source IPs and currency support have been verified with Betnex.

The code accepts only the official Betnex test and production base URLs. It rejects arbitrary URLs. If real money was requested but any readiness condition is missing, Casino provider/game listing and launch endpoints fail closed; they never fall back to the RapidAPI demo path. Real-money mode is additionally blocked unless the production HTTPS endpoint is selected. The lobby reports `REAL_NOT_CONFIGURED` whenever real money was requested but protocol verification, HTTPS production endpoint or the production callback IP allowlist is missing.

## Test and production limitations

Betnex's November 2026 API v2.2 PDF documents the test URL on port 8055 as launch/balance-sync testing and says callback delivery is not available there. The callback handler therefore also needs the Betnex Callback Tester and local/integration tests. Check the account's allowed test currency; test providers may not support IDR.

Betnex documentation distinguishes demo/fun launches from seamless-wallet launches. A demo/fun session uses the studio's play balance and does not call the operator wallet. Real GASTERUS balance debits and wins require the seamless-wallet real-money session for the same game.

## Remaining provider-specific go-live inputs

- Confirm the account's assigned API version. This branch implements the V1 single callback; V2 balance/betwin/rollback/finish and newer HMAC/timestamp signing are not implemented in this branch.
- Confirm whether the account requires AES encryption and obtain its exact key/format before enabling traffic.
- Obtain Betnex's callback source IP list and configure it in the backend and Cloudflare edge firewall.
- Complete Betnex Callback Tester cases, currency/game availability checks, and balance/round reconciliation.
- Only then enable the real-money switch in a separately authorized production change.
