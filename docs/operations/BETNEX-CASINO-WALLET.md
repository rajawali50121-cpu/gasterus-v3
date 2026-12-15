# BetNex seamless wallet integration

## GASTERUS wallet contract

Casino game launches and all balance changes are handled server-side. The GASTERUS PostgreSQL ledger remains the authoritative member balance. A Betnex V1 callback is applied once within a PostgreSQL transaction using the scoped callback idempotency key; the wallet posts the net amount through the existing ledger transfer function.

- Bet: debit the member balance.
- Win: credit the member balance.
- Refund or correction: apply the signed callback amount.
- Duplicate serial: return the current balance without a second ledger transfer.
- Duplicate callback: return HTTP 200 with `success: true`, `handle: true`, and the current balance without another ledger transfer.
- Invalid source IP, API key, member identity, currency, or malformed payload/amount: return HTTP 400 without wallet mutation.
- Internal/database failure: return HTTP 500 so Betnex can retry.
- Insufficient member balance is a valid callback with a business rejection: persist the rejected serial and return HTTP 200 with `handle: false` and the current balance. Replaying that same serial must not debit a later top-up.

## Betnex configuration

Configure only in an isolated Railway staging environment first. Never place secrets in source files or chat.

- `BETNEX_BASE_URL`: `http://livecasinoapi.betnex.co:8055/casino` for the documented test API; production is `https://livecasinoapi.betnex.co/casino`.
- `BETNEX_API_KEY`: private API key supplied by Betnex.
- Callback payload field `api_key` must match the same `BETNEX_API_KEY` sent in the `x-betnex-key` request header, as specified by Betnex V1.
- `BETNEX_USERNAME_PREFIX`: stable 2–3 character lowercase alphanumeric account prefix; default `gtr`. Do not change after member aliases have been registered.
- `BETNEX_CALLBACK_ALLOWED_IPS`: comma-separated exact Betnex callback source IPs supplied by Betnex. Configure the same allowlist at the edge.
- `BETNEX_CALLBACK_IP_SOURCE_VERIFIED=true`: set only after confirming that the backend obtains the real client IP from a trusted Cloudflare/Railway proxy chain, not an untrusted client-supplied `X-Forwarded-For` value.
- `BETNEX_CALLBACK_TESTING_ENABLED=true`: enables the plaintext Callback Tester path only when the Test API URL is selected and real-money mode is off. It must use a dedicated isolated staging database, never the member production ledger. The code also requires `RAILWAY_ENVIRONMENT_NAME` to be a non-`production` environment when running on Railway; it refuses this flag in Railway `production`.
- `BETNEX_REAL_MONEY_ENABLED=true` and `BETNEX_SEAMLESS_WALLET_PROTOCOL_VERIFIED=true`: enable only after the account's exact callback version, encryption requirements, source IPs and currency support have been verified with Betnex.
- BetNex API calls use a minimum 10-second request timeout; 5xx/network failures retry with jittered 1s, 2s, 4s and 8s backoff. 4xx responses are not retried.
- The member lobby uses the IDR-filtered game list for eligibility and joins it with `/getallgamesandprovider` for provider image assets; inactive or unsupported IDR games remain hidden.

The code accepts only the official Betnex test and production base URLs. It rejects arbitrary URLs. If real money was requested but any readiness condition is missing, Casino provider/game listing and launch endpoints fail closed; they never fall back to the RapidAPI demo path. Production real-money mode is deliberately hard-disabled in this branch because the account-specific AES request-encryption and callback-decryption contract has not been supplied and no production cipher adapter exists. A configuration flag alone cannot override this code-level gate.

## Test and production limitations

Betnex's November 2026 API v2.2 PDF documents the test URL on port 8055 as launch/balance-sync testing and says callback delivery is not available there. The callback handler therefore also needs the Betnex Callback Tester and local/integration tests. Check the account's allowed test currency; test providers may not support IDR.

Betnex documentation distinguishes demo/fun launches from seamless-wallet launches. A demo/fun session uses the studio's play balance and does not call the operator wallet. Real GASTERUS balance debits and wins require the seamless-wallet real-money session for the same game.

## Remaining provider-specific go-live inputs

- Confirm the account's assigned API version. This branch implements the V1 single callback; V2 balance/betwin/rollback/finish and newer HMAC/timestamp signing are not implemented in this branch.
- Obtain the account-specific AES request-encryption and callback-decryption contract (algorithm/mode, key encoding, IV/nonce, padding/authentication, and sample vectors), then implement and test it. Live production traffic remains disabled until that adapter exists.
- Obtain Betnex's callback source IP list and configure it in the backend and Cloudflare edge firewall. The callback's forwarded-IP trust chain also requires edge/deployment verification before production activation.
- Complete Betnex Callback Tester cases, currency/game availability checks, and balance/round reconciliation.
- Only then enable the real-money switch in a separately authorized production change.
