# GASTERUS Sportsbook — Production Architecture & Go-Live Controls

## Approved runtime architecture

GASTERUS owns the complete betting and pricing path. Sportradar is a data supplier only; it does not set member-facing prices and is never called during ticket placement.

```
Soccer API v4 ──> Soccer normalizers ──> Supabase PostgreSQL
                                          │
Odds Comparison Regular v1 (optional) ────┤
                                          v
                               GASTERUS internal model
                               Elo / Poisson probabilities
                                          │
                               margin + liability balancing
                                          │
                               internal markets / selections
                                          │
                               member betting API
                                          │
                               atomic settlement
```

### Provider boundaries

- **Soccer API v4** supplies fixtures, event status, timeline/incidents, period scores and verified final results.
- **Odds Comparison Regular v1** is an optional, isolated feed with its own quota configuration and the shared Redis 1-QPS scheduler. Its presence is not a prerequisite for internal FT/HT pricing or ticket acceptance.
- The Odds Comparison Prematch V2 integration is retired: no client endpoint, worker, supervisor entry, runtime flag, quota gate, readiness dependency or ticket-time request is part of this architecture.
- No provider bookmaker price is accepted as a member-facing price. The internal Elo/Poisson model creates fair probabilities; GASTERUS applies margin, liability balancing and odds expiry.

## Microservice pipeline

1. **Soccer pollers:** fetch fixtures, timeline and results under product-specific quota limits and the global Redis 1-QPS gate.
2. **Normalizer:** canonicalize provider IDs to `sr:sport_event:<id>`, preserve source timestamps, and fail closed on malformed or ambiguous events.
3. **Internal model worker:** consume verified Soccer event/team/result data, update Elo state, calculate FT/HT 1X2, Asian Handicap and totals probabilities, then publish internal markets.
4. **Internal odds engine:** apply margin, price bounds, liability balancing, exposure locks and automatic betstop controls.
5. **Betting API:** read and lock internal market/selection versions; validate expiry, event state, betstop, limits, wallet balance and reserve inside one PostgreSQL transaction. It makes no Sportradar request.
6. **Settlement worker:** settle only from verified Soccer API v4 normal-time results, with idempotent ledger posting, row-level locking, void/refund and correction review controls.

## Infrastructure

- **Frontend:** Cloudflare Pages.
- **API and worker supervisor:** Railway.
- **Database of record:** Supabase PostgreSQL with ACID transactions and the shared ledger.
- **Redis:** cache, queue, global provider request pacing, worker leases and short-lived state.
- **Deployment:** Docker; the existing worker supervisor launches only the retained Regular v1, Soccer v4, internal-model and settlement processes.

Historical database migrations are retained as migration history. Their legacy provider-mapping records are not active runtime requirements and must not be used to reintroduce the retired feed.

## Readiness gates

Bet acceptance remains closed unless all checks pass:

- Internal model status and heartbeat are healthy and fresh.
- Soccer result and fixture/timeline workers are healthy; provider timestamps and result-period validation pass.
- Settlement worker heartbeat and liquidity summary are healthy.
- Stake and payout limits are valid for single and parlay tickets.
- `SYSTEM:SPORTSBOOK_RISK_RESERVE` covers the configured maximum profit exposure.
- Internal markets and selections are active, fresh, correctly versioned and not suspended by betstop.
- Event-scoped result-correction review checks are readable and do not block the selected event.
- `SPORTSBOOK_BET_ACCEPTANCE_ENABLED=true` and `SPORTSBOOK_SETTLEMENT_ENABLED=true` are explicitly configured only after the staging gates pass.

No readiness condition may require an Odds Comparison Prematch V2 flag, URL, quota baseline or provider market mapping. Regular v1 remains optional and cannot block otherwise healthy internal FT/HT pricing.

## Quota and failure policy

- Enforce one provider request per shared Redis QPS slot across enabled Sportradar feeds.
- Keep separate rolling quota ledgers for Soccer v4 and Regular v1; never copy usage or quota between products.
- Use smart polling, per-date caching and backoff. A failed or incomplete provider response must not replace a last-known-good snapshot.
- Provider failures may stale or suspend affected feed data; they must never mutate an accepted ticket, wallet balance or settlement ledger.
- Member ticket placement performs no provider request and does not consume a provider quota reserve.

## Financial and settlement invariants

- Ticket acceptance, stake debit, exposure reservation, ticket legs and audit record commit in one PostgreSQL transaction.
- Use fixed-point integer arithmetic for odds and payout.
- Lock wallet, internal market, selection and exposure rows before mutation.
- Enforce idempotency keys and unique ledger references to prevent double debit or payout.
- Settlement uses row-level locks and `SKIP LOCKED`; repeated delivery cannot post a second payout.
- Asian Handicap and totals support quarter-line outcomes, including half-win and half-loss.
- Result revisions after settlement enter the event-scoped Owner review path; never silently rewrite a completed ledger transaction.
- Void/refund and exposure release must be atomic, auditable and idempotent.

## Release checklist

- [ ] Confirm Supabase backup and a tested restore path before production financial traffic.
- [ ] Verify isolated staging uses no production database or member funds.
- [ ] Verify Soccer v4 fixtures, timeline and final-result ingestion with source timestamps.
- [ ] Verify internal Elo/Poisson model publication for FT and HT markets.
- [ ] Verify margin, liability balancing, market expiry and automatic betstop.
- [ ] Verify single/parlay stake limits and risk-reserve coverage.
- [ ] Run end-to-end virtual ticket tests for win, lose, draw, push, half-win, half-loss, void and duplicate settlement.
- [ ] Verify event-scoped result correction, rollback/refund and balanced ledger behavior.
- [ ] Run all CI checks on the exact Draft PR head.
- [ ] Keep the PR in Draft until evidence is complete; no merge or production deployment without explicit approval.
