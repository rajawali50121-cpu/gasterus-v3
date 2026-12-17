# GASTERUS — Railway and Feed Architecture

## Target topology

| Component | Responsibility |
|---|---|
| Cloudflare Pages | Frontend delivery; staging/testing uses the Pages free URL |
| Railway `gasterus-api` | Application API, authentication, member/admin routes, betting orchestration |
| Railway `gasterus-soccer-worker` | Existing worker supervisor for Soccer v4, optional Regular v1, internal pricing and settlement workers |
| Supabase PostgreSQL | Operational source of truth for sportsbook events, markets, bets, wallet, ledger and settlement |
| Railway Redis | Cache, queue, distributed locks, global Sportradar pacing, product quota ledgers and worker heartbeats |

Do not create additional Railway services during stabilization unless a verified capacity or isolation requirement proves they are necessary. Keep the existing API and worker deployment topology.

The currently inspected staging project is `gasterus`, environment `staging`. Staging deployment status is not proof of production readiness. Production domains and DNS are outside this staging change.

## Fixed Sportradar feed pipeline

`Soccer API v4 + Odds Comparison Regular v1 (feed only) → shared 1-QPS Redis limiter → SRID normalizer → feed-scoped persistence → GASTERUS internal odds/risk engine → betting → atomic settlement`

### Soccer API v4

Soccer v4 supplies:
- Fixtures and scheduled kickoff.
- Event status and live state.
- Timeline/incidents, including goal, penalty and red-card signals.
- First-half and full-time period scores.
- Verified regulation-time final results and correction observations.

Use Soccer v4 as the result authority. FT settlement uses regulation-time scores. HT settlement uses the first `regular_period` score with `number=1`. Preserve source timestamps and quarantine ambiguous, incomplete or corrected results for the existing review process.

### Odds Comparison Regular v1

Regular v1 is an optional, isolated reference feed. It is not a member-facing odds engine and is not called during ticket placement.

- Use the Regular v1 endpoint and payload contract only.
- Normalize its event ID to the canonical Soccer `sr:sport_event:{id}` key without fuzzy matching.
- Keep source data and quota accounting isolated from Soccer v4.
- Use the shared Redis QPS limiter for every Sportradar product request.
- A disabled, stale, exhausted or unavailable Regular v1 feed must not block internal FT/HT pricing or betting readiness.

### Explicitly retired provider integration

Odds Comparison Prematch V2 is not part of the target system. It must not exist as an active endpoint/client, worker, supervisor entry, runtime feature switch, quota reservation, readiness condition, ticket-time request, Docker build target or deployment dependency.

Historical migration filenames and database audit records are retained as immutable migration history; they are not active provider integrations. Internal table names such as `sportsbook_v2_*` identify the existing GASTERUS schema generation and do not imply a dependency on a Sportradar Prematch V2 product.

## GASTERUS-owned odds and risk engine

GASTERUS calculates final member prices internally from its own model and permitted match/reference inputs.

- Generate FT and HT 1X2, Asian Handicap and Over/Under markets with explicit market period and line/specifier.
- Apply configured margin to the fair-price model.
- Recalculate prices from member volume and open exposure using liability balancing.
- Apply market-level and event-level risk limits.
- Auto-betstop immediately on dangerous timeline incidents (goal, penalty, red card), stale event state, feed inconsistency or model failure.
- Never silently fall back to provider odds as member-facing prices.
- Persist price version, model version, source timestamps and risk decision for audit.

## Betting and atomic settlement

Ticket placement reads the internal market snapshot and performs no Sportradar request. The betting transaction must atomically validate market/selection state, limits, member balance and exposure; debit/hold stake; reserve liability; create ticket legs; and write ledger/audit records.

Settlement uses Soccer v4 verified results and the existing PostgreSQL transaction boundary:
- Idempotency keys and unique ledger references prevent duplicate settlement.
- Row-level locks protect wallet, ticket, exposure and ledger state.
- Asian Handicap and totals support push, half-win and half-loss.
- Void/refund and rollback are atomic, auditable and idempotent.
- Post-settlement result corrections follow the existing review path; never silently rewrite a completed ledger transaction.

## Runtime and release controls

- Soccer v4 workers are controlled by `SPORTRADAR_SOCCER_ENABLED`.
- Regular v1 feed is controlled independently by `SPORTRADAR_REGULAR_ENABLED`.
- Internal model, bet acceptance and settlement retain separate controls.
- Product quotas are separate; the shared Redis pacer enforces global 1-QPS request spacing.
- Keep secrets server-side in Railway sealed variables.
- Do not use production databases for tests. Use isolated staging and virtual tickets.
- Keep PR #211 Draft until the repository, staging variables, CI and end-to-end staging evidence are reconciled. No merge or production deployment without explicit approval.
