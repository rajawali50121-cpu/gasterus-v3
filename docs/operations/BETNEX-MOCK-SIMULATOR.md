# Betnex Mock Simulator — Development/Staging Only

## Safety boundary

The simulator is disabled by default. It is not a provider integration and does not require a Betnex commercial account or a live provider API key.

The simulator is enabled only when all conditions hold:

- `BETNEX_MOCK_ENABLED=true`
- `BETNEX_MOCK_CALLBACK_KEY` is at least 32 characters
- `NODE_ENV` is not `production`
- If running on Railway, `RAILWAY_ENVIRONMENT_NAME=staging`

The simulator is always unavailable in production. Do not set these variables in production.

Every simulator route requires an authenticated MEMBER session and a username beginning with `casino_mock_`. The mock callback derives the member ID from that authenticated session; the browser cannot select another member. The callback key is server-side only.

Use only a disposable casino test member and isolated staging/development database. Never use a real member account, production database, or real member funds.

## Routes

All routes are under the existing member proxy boundary:

- `GET /api/member/casino/mock/casino/getallproviders`
- `GET /api/member/casino/mock/casino/getallgamesandprovider?provider=SPRIBE`
- `POST /api/member/casino/mock/casino/getgameurl`
- `GET /api/member/casino/mock/play?...`
- `GET /api/member/casino/mock/simulator.js`
- `POST /api/member/casino/mock/callback`

Launch URLs are signed, bound to the authenticated test member, and expire after 60 seconds.

## Callback behavior

The simulator invokes `processBetnexMockCallback`, which delegates to the existing Betnex callback core and existing PostgreSQL ledger transfer. It does not implement a second balance or ledger path.

Supported UI actions:

- Bet 100
- Win 250
- Refund bet 100 (negative bet amount)
- Retry the exact last payload and serial number

The existing callback idempotency scope remains member + game UID + game round + serial number. A duplicate retry must return the current balance without another ledger transfer. The same serial may be used in a different game round.

## Validation

Run from the repository root:

```bash
npm test --prefix backend
node --test backend/tests/casino-betnex-mock.test.js backend/tests/casino-wallet.test.js
```

The PostgreSQL integration suite remains restricted to a disposable local test database as enforced by its existing guard. No migration is added by this feature.

## Deployment boundary

This PR does not deploy to Railway, change Supabase, create a new service, or change Cloudflare production configuration. Enable the mock only after review and only in the isolated staging environment.
