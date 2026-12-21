# GASTERUS Deployment Baseline: Cloudflare, Railway, Supabase

Status: implementation baseline only. This document does not authorize a production deployment.

## 1. Cloudflare Pages

The repository already contains a Pages Advanced Mode worker at `frontend/_worker.js`. Do not create a second gateway Worker or replace it with a separate Pages Function without a demonstrated need.

Configure the existing Pages project as follows:

- Production branch: `master` until the reviewed deployment branch is merged.
- Root directory: `frontend`.
- Build command: none (the frontend is currently static HTML/CSS/JS).
- Build output directory: `.`.
- Advanced Mode: keep `frontend/_worker.js` at the output root.
- Required environment binding for both Preview and Production: `BACKEND_URL=https://<new-railway-api-domain>`.
- Do not put Supabase credentials, Sportradar keys, or Railway secrets in Pages variables or browser-visible frontend variables.

The Pages worker proxies API/member/admin paths to `BACKEND_URL`; static assets continue through `env.ASSETS`. It only caches the explicitly allow-listed public GET endpoints. Member, admin, betting, quote, cashout, settlement, and internal paths must remain uncached.

The worker now fails closed with HTTP 503 if `BACKEND_URL` is missing or is not a valid HTTPS origin (localhost is permitted for local development). There is deliberately no fallback to the old Railway production hostname.

## 2. Railway project in the new account

The new Railway account/workspace must be connected and selected before provisioning. No project or service is created by this branch.

Target topology should reuse the existing repository and its current runtime entrypoints:

### API service
- Repository: `rajawali50121-cpu/gasterus-v3`.
- Dockerfile: `deploy/Dockerfile`.
- Runtime: `node deploy/launcher.js` (Dockerfile default).
- Pre-deploy command: `node deploy/predeploy.js`.
- Healthcheck: `/healthz`, timeout 300 seconds; graceful draining: 15 seconds.
- Required runtime configuration includes `DATABASE_URL`, `DATABASE_PROVIDER=supabase`, `REDIS_URL`, and the unique secrets validated by `deploy/launcher.js`.
- Set a private `OWNER_PASSWORD` (14–128 characters) and optionally `OWNER_USERNAME` before the first predeploy if the initial OWNER account must be bootstrapped. Do not put this password in Cloudflare variables or source control.
- Keep the launcher's existing `worker.js` and `feed-worker.js` enabled: they handle the shared platform job queue/lottery settlement and TOTO feed polling. The separate sportsbook worker service is not a replacement for these platform workers.

### Soccer feed worker
- Dockerfile: `deploy/Dockerfile.sportsbook-v2-worker` (existing supervisor runtime; no extra worker service is required).
- Runtime: `node backend/src/sportsbook-next/worker-supervisor.js` (Dockerfile default).
- Requires the same `DATABASE_URL`, `DATABASE_PROVIDER=supabase`, and `REDIS_URL` as the API, plus the Sportradar Soccer v4 key and explicit quota baseline variables.
- The worker is monitored through Redis heartbeats; do not add a public domain solely for liveness.
- Do not enable the feed until the account's exact trial entitlement, quota remaining, and endpoint access have been checked.

### Redis
- One shared Redis instance (existing image baseline: `redis:8.2`) is required by API/worker coordination, quota reservations, locks, and queues.
- API and worker must use the same `REDIS_URL`.
- The Redis service must have AOF enabled and its effective Redis data directory must be backed by a persistent Railway volume. AOF without a persistent volume does not protect the rolling 30-day provider quota ledger against container replacement/redeployment.
- Before enabling either Sportradar worker, verify the mounted volume and Redis persistence state after a controlled restart. Do not treat `appendonly yes` alone as proof of durable quota history.
- Current staging audit: Redis reports `--appendonly yes`, but Railway's staging environment inventory shows no volume attached to `gasterus-redis`. Persistent quota storage is therefore NOT PROVEN. Do not increase polling or enable provider traffic until a persistent volume is attached and verified.
- Confirm that the chosen Railway plan and workspace can host it within the approved cost limit before provisioning.

Do not add more Railway services merely to mirror folders or code modules. A process split is justified only where the existing entrypoints and resource isolation require it.

## 3. Supabase PostgreSQL primary database

The application uses node-postgres and reads `DATABASE_URL`; the prior Supabase integration was only a member-history projection, not the operational database. When `DATABASE_PROVIDER=supabase`, member-history projection reads/sync are disabled and migration `068_supabase_primary_disable_history_outbox.sql` removes the redundant Railway-to-Supabase outbox triggers. Member history then reads directly from the operational PostgreSQL tables.

Before pointing Railway at Supabase:

1. Audit all backend migrations in numeric order, including duplicate prefixes, dependencies, extensions, triggers, indexes, functions, and seed/owner bootstrap behavior.
   - The existing Supabase CLI migration ledger is separate from the backend runner. The backend runner records its applied filenames in `public.schema_migrations`; do not copy the backend SQL files into Supabase CLI migrations or apply them twice.
2. Verify every production code path uses the intended schema and the same database connection.
3. Test the complete migration chain on an isolated PostgreSQL 17 database.
4. Set `DATABASE_PROVIDER=supabase` so the backend rejects non-Supabase hosts and Supabase transaction-mode pooling. Use a Supabase direct connection or Session Pooler on port `5432`; the migration runner uses a session-level advisory lock, so transaction-mode pooling on port `6543` is incompatible.
5. The backend now detects Supabase hosts and enables TLS with certificate verification by default. `DATABASE_SSL` may explicitly override TLS for other providers, but `DATABASE_PROVIDER=supabase` rejects TLS being disabled.
6. Set `DATABASE_PROVIDER=supabase` and the same Supabase Session Pooler `DATABASE_URL` on both Railway API and sportsbook worker services. Both processes must use the same database and TLS connection. Configure these only in Railway's private service variables; never place the connection string in Cloudflare Pages or frontend code.
7. Run migrations only after the reviewed migration set and recovery plan are approved. The existing Railway predeploy command is `node deploy/predeploy.js`; it runs migrations, seed, owner bootstrap, schema readiness, and sportsbook readiness verification.
8. Do not enable `SUPABASE_MEMBER_HISTORY_SYNC_ENABLED` or `SUPABASE_MEMBER_HISTORY_READS_ENABLED` for Supabase-primary mode. Migration 068 disables the old cross-database outbox triggers and the API reads member history directly from the primary operational tables.

No schema changes or production migrations are performed by this branch.

## 4. Sportradar Free Trial controls

The Soccer v4 worker already has quota-aware polling and requires explicit quota values when enabled. Set and verify, from the actual provider dashboard/contract:

- `SPORTRADAR_SOCCER_ENABLED`
- `SPORTRADAR_SOCCER_API_KEY`
- `SPORTRADAR_SOCCER_ACCESS_LEVEL=trial`
- `SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS`
- `SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE`
- `SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED=true` only after checking the provider usage report when a key is shared with another product.

Keep the configured non-live Soccer v4 Daily Summaries poll interval at 60 minutes. Do not infer Odds Comparison market entitlement from Soccer API access. Do not open betting on a market whose feed entitlement, mapping, freshness, or result contract is unverified.

Odds Comparison, Regular V1, Soccer v4 results, and Soccer v4 timeline clients already route request admission through the same Redis-backed 1.1-second QPS reservation and shared 429 cooldown. A new unit test and Redis integration test now verify that cross-product gate. Keep Odds Comparison and Regular V1 disabled unless their separate trial entitlements are confirmed; Soccer v4 trial access does not imply Odds Comparison access.

## 5. Cross-product release gates

- **Sportsbook:** do not enable real-money bet acceptance until the model and risk/settlement gates below are evidenced.
- **TOTO/Lottery:** keep `TOTO_AUTO_SETTLEMENT_ENABLED=false`, `TOTO_SINGLE_SOURCE_CAN_PUBLISH_VERIFIED=false`, and `TOTO_PUBLISH_SINGLE_SOURCE=false` until source authority, independent result reconciliation, draw correction handling, and rollback have been verified.
- **Casino:** keep `BETNEX_REAL_MONEY_ENABLED=false` until the seamless-wallet protocol, callback amount precision, currency units, and idempotent duplicate/reversal behavior are explicitly verified. The code defaults real-money mode off unless the protocol-verification flag is true.

## 6. In-house model acceptance gate

The current in-house soccer model is a deterministic Elo + Poisson baseline with small-sample shrinkage and a fixed 45% first-half goal-share prior. It is not yet a validated ML model and no out-of-sample calibration/backtest evidence has been produced from a representative historical dataset.

- Keep `SPORTSBOOK_BET_ACCEPTANCE_ENABLED=false` until model calibration is evidenced.
- Before accepting real stakes, run a historical replay/backtest by competition and period; report calibration (Brier/log loss), market pricing error, drawdown/liability simulation, and drift.
- Keep HT markets closed or explicitly marked unavailable if first-half result coverage or calibration is insufficient. Do not label the fixed 45% prior as learned or AI-calibrated.

## 7. Merge and deployment gates

This branch is not ready to merge or deploy until all of the following are evidenced:

- Cloudflare Pages worker tests pass, including missing/invalid backend origin cases.
- Full backend test suite and syntax checks pass on the branch.
- CI is green.
- Supabase migration compatibility and RLS/security audit are complete.
- API and worker use the same Supabase database and Redis instances.
- Global Sportradar 1-QPS coordination is implemented across all active Sportradar products.
- Trial endpoint and market entitlements are verified.
- Settlement concurrency, duplicate delivery, rollback/void, and Asian Handicap quarter-line tests pass.
- New Railway account/workspace and cost boundary are confirmed.
- A deployment and rollback checklist is reviewed.

Never merge, deploy, change DNS, or run production migrations solely because this document exists.
