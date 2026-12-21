# Supabase member history read models

> **LEGACY ARCHITECTURE — NOT THE CURRENT SUPABASE-PRIMARY RUNBOOK.** This document describes the former Railway-primary / Supabase-read-projection design. The current GASTERUS staging architecture uses `DATABASE_PROVIDER=supabase` with Supabase PostgreSQL as the operational database; member history reads directly from that database, and migration 068 disables the old cross-database outbox path. Do not enable the legacy `SUPABASE_MEMBER_HISTORY_SYNC_ENABLED` or `SUPABASE_MEMBER_HISTORY_READS_ENABLED` flags, or apply the legacy Railway outbox migration 054, for the current Supabase-primary stack. The remaining content is retained only for historical/legacy Railway-primary environments.


## Authority boundary

Railway PostgreSQL remains the sole source of truth for GASTERUS users, member IDs, wallet balances, double-entry ledger, bet acceptance, sportsbook settlement, deposit/withdrawal state and payout execution. Supabase holds only read projections. No browser or member client receives the Supabase service-role key, and no Supabase table is allowed to write back into Railway.

GASTERUS member authentication remains the existing Railway-backed member session. The API derives `member_id` from the verified session and never accepts a member ID supplied by the caller.

## Read models

| Supabase table | Railway source | Purpose |
|---|---|---|
| `member_betting_history` | `sportsbook_v2_tickets`, `sportsbook_v2_ticket_legs`, `sportsbook_v2_events`, `bet_orders`, `bet_items` | Member ticket, selections, accepted odds, result status and potential payout |
| `member_payout_history` | Positive member-owned `ledger_entries` joined to `ledger_transactions` and `ledger_accounts` | Actual credited payout/refund only |
| `member_transaction_history` | Member-owned ledger entry joined to its ledger transaction | Signed balance movement and balance before/after |
| `member_wallet_request_history` | `wallet_requests`, `money_transaction_events` | Deposit/withdraw request lifecycle without raw provider payloads |

The current payout allowlist is deliberately narrow:
- Sportsbook: `SPORTSBOOK_BET_PAYOUT`, `SPORTSBOOK_BET_VOID_REFUND`, `SPORTSBOOK_BET_PUSH_RETURN`, `SPORTSBOOK_BET_PARTIAL_LOSS_RETURN`, and `SPORTSBOOK_BET_MANUAL_VOID_REFUND`, each with its corresponding sportsbook reference type.
- Legacy cash betting: `BET_PAYOUT` and `BET_VOID_REFUND` with reference type `BET_ORDER`.

A positive ledger entry must belong to the member's `MEMBER` ledger account. Potential payout, ticket snapshots, settlement revision payout fields and system-account transfers are never treated as money paid to a member.

## Delivery and safety

Railway migration `054_supabase_member_history_outbox.sql` adds a transactional outbox and source triggers. The ledger trigger is deferred until commit so the paired ledger entries already exist. The worker claims rows using `FOR UPDATE SKIP LOCKED`, retries with exponential backoff, reclaims abandoned locks and dead-letters items after 12 attempts. Delivery is at least once; Supabase upserts use source IDs as stable conflict keys.

The sync worker is gated by `SUPABASE_MEMBER_HISTORY_SYNC_ENABLED=true`; Supabase-backed member reads use a separate `SUPABASE_MEMBER_HISTORY_READS_ENABLED=true` flag. Both default to false. Turn on sync first while all reads remain on Railway. After the outbox backfill is complete and reconciled, enable reads. A Supabase read error then returns a controlled 503; it does not silently switch sources. The worker also requires `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.

The Supabase schema is versioned under `supabase/migrations/` as `20261202155916_gasterus_member_read_models_v1.sql`, `20261202161132_gasterus_member_betting_details_v1.sql`, and `20261202235739_gasterus_wallet_history_display_fields_v1.sql`. The latter adds a safe details object for legacy bet display metadata. Wallet history keeps the display fields used by the member pages (method name, note, rejection reason, reference and lifecycle timestamps). The payout account number in the read model is masked to its last four digits; raw proof-image payloads and raw money-event metadata are not copied. The four Supabase tables have RLS enabled. `anon` and `authenticated` have no table privileges; only the backend's service role may access them. Do not loosen these grants or expose the key to Cloudflare Pages/browser JavaScript. Since there is no Supabase Auth mapping for GASTERUS accounts, do not create a policy that assumes `auth.uid() = users.id`.

### Transactional-outbox failure semantics

The source triggers perform a small synchronous insert into the Railway outbox inside the originating source transaction. This preserves atomic enqueueing, but it is not an asynchronous/non-blocking trigger: if the outbox insert or trigger function fails (for example, due to a schema, permission, or storage error), PostgreSQL aborts the originating transaction too. Treat this as an intentional consistency trade-off and monitor trigger/outbox health. Supabase network failures do not directly block source writes because the trigger makes no Supabase network call; the worker's Supabase HTTP failures occur after commit and are retried independently.

### Production deployment guard

The Railway production API and sportsbook worker currently deploy from feat/sportsbook-bet-acceptance-core. Railway GitHub autodeploys run on commits pushed to the linked branch, and the API predeploy runs the complete Railway migration runner before startup. Therefore merging this PR into its current base branch can trigger a production deploy and apply migration 054 automatically; do not merge this PR into that branch until a supported database backup/recovery path and a production-like clone test exist. The production-linked Railway project has only its production environment, PITR is disabled, and the Postgres volume has no manual backups or schedules. A separate project named `gasterus-sportsbook-staging` exists, but its `staging` environment currently has no services or volumes and is not a production-like database clone. Keep the PR separate and its feature flags disabled until the deployment path is made safe.

## Member API

- `GET /api/member/history/betting?limit=20&offset=0`
- `GET /api/member/history/payouts?limit=20&offset=0`
- `GET /api/member/history/transactions?limit=20&offset=0`
- `GET /api/member/history/wallet-requests?limit=20&offset=0`
- Existing `GET /api/member/sportsbook/v2/tickets` also reads the Supabase betting projection when the feature flag is on.

All routes require `memberSession(req)`; `member.userId` is the only member filter. Limits are bounded (100 rows for betting/ledger and 300 for wallet requests) and offsets at 1,000,000. Existing `GET /api/member/bets`, `GET /api/member/wallet-requests`, and `GET /api/member/wallet-ledger` also switch to their Supabase read models only when the flag is enabled; otherwise they retain Railway reads. The member sportsbook history page now calls the v2 ticket endpoint.

## Activation checklist

This branch is not a production activation. Before enabling it:
1. Review and test Railway migration 054 on an isolated, production-like database copy with the complete migration chain. Confirm outbox trigger cost and backfill size.
2. Apply the migration through the approved Railway release process only after a supported backup/recovery path is available.
3. Add the Supabase project URL and service-role key as Railway-only secrets. Keep the feature flag false during initial deployment.
4. Enable sync on one controlled worker/runtime, then verify pending/completed/dead outbox counts and source-to-projection reconciliation.
5. Verify member endpoint ownership with two different GASTERUS accounts; confirm no cross-member data, no duplicate payouts, and no secret/provider payload exposure. Confirm withdrawal account numbers are masked and raw proof images are not projected.
6. Enable `SUPABASE_MEMBER_HISTORY_READS_ENABLED=true` only after successful reconciliation. Keep Railway rollback available by setting the read flag false; sync can remain enabled for continuous projection updates.

No production migration, environment variable, deployment, worker activation or member-data copy was performed by this branch change.
