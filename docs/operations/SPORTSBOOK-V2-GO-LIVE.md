# GASTERUS Sportsbook v2 — Go-live runbook

## Architecture

The provider and financial paths are deliberately separate:

1. **Odds Comparison Prematch v2 worker** imports event metadata and prices from every page of the official Daily Sport Event Markets feed, joined only by exact `sr:sport_event` URN. The worker completes pagination before publishing a snapshot. Change Log polling and separate Daily Schedules polling are disabled in this release.
2. **Soccer API v4 result worker** independently polls daily summaries for tracked events after the configured result buffer. It stores provider time separately from local receipt time and treats only verified `closed` results with complete scores, or provider-confirmed `cancelled`, as settleable.
3. **Member API** exposes only operator-approved, verified full-time Soccer 1X2 selections. Before opening a financial transaction, the server requests the exact Sportradar Sport Event Markets endpoint for each leg and checks event ID, confirmed schedule, not-started status, replacement status, exact market/book/outcome identity, live/removed flags, and exact decimal odds. It then re-reads the stored snapshot and mapping inside the ledger transaction. Any provider, quota, timeout, price, or snapshot failure rejects the ticket. The feature remains default-off until production quota headroom and credentials are explicitly configured.
4. **Settlement worker** settles only verified result contracts, using the existing GASTERUS double-entry ledger. Stake is held in `SYSTEM:SPORTSBOOK_HOLD`; potential profit is reserved from `SYSTEM:SPORTSBOOK_RISK_RESERVE`. Unused reserve is released atomically.
5. **Owner review queue** quarantines result changes received after settlement. No automatic wallet reversal or additional credit is attempted.

## Official provider contracts

- Odds Comparison Prematch v2 base: `https://api.sportradar.com/oddscomparison-prematch/{trial|production}/v2/{language}`.
- Soccer API v4 base: `https://api.sportradar.com/soccer/{trial|production}/v4/{language}`.
- Both products authenticate server-side using the `x-api-key` header.
- Prematch flow: Daily Sport Event Markets provides event metadata and market prices in the same paginated feed. The Change Log endpoint is not called by this release.
- Trial access is documented as using the same real-world data as production, with lower rate limits and rare exceptions; it is not documented as a fixed five-event cap. A response with `X-Max-Results: 5` means the queried sport/date feed exposed five results for that request. Check the exact UTC date, configured bookmaker/competition coverage, and future dates before blaming pagination or the access tier.
- Soccer results use Soccer v4 Daily Summaries and preserve the exact `sr:sport_event:` URN. Do not join by team names, kickoff time, or legacy `sr:match:` IDs.

Official references:
- Odds Comparison API Basics: https://developer.sportradar.com/odds/docs/oc-ig-api-basics
- Sport Event Markets: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets
- Sport Event Markets Change Log: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets-change-log
- Monitoring Odds Changes: https://developer.sportradar.com/odds/docs/oc-ig-monitoring-odds-changes
- Soccer API Basics: https://developer.sportradar.com/soccer/docs/soccer-ig-api-basics
- Soccer Daily Summaries: https://developer.sportradar.com/soccer/reference/soccer-daily-summaries
- Soccer event statuses and `match_status`: https://developer.sportradar.com/soccer/reference/soccer-faq
- UOF Bet Settlement concepts (reference only; not the currently integrated result feed): https://docs.sportradar.com/uof/data-and-features/messages/event/bet-settlement

## Required independent services

Deploy these as separate Railway services from the same repository and shared PostgreSQL/Redis references. Do not run more than one replica of each polling worker unless its distributed lock and quota model is explicitly reviewed.

| Service | Entrypoint / image | Required flag |
|---|---|---|
| API | existing GASTERUS backend | existing production API |
| Odds discovery (bulk markets) | `node src/sportsbook-next/worker.js` | `SPORTRADAR_ODDS_ENABLED=true` |
| Soccer v4 results | `deploy/Dockerfile.soccer-v4-worker` | `SPORTRADAR_SOCCER_ENABLED=true` |
| Ticket settlement | `deploy/Dockerfile.sportsbook-settlement-worker` | `SPORTSBOOK_SETTLEMENT_ENABLED=true` |

The Odds Comparison worker remains separately controlled by its own quota flag. Change Log is hard-disabled in code; keep all betting flags false during initial deployment.

## Configuration gates

Use `backend/.env.sportsbook-v2.example` as a variable-name reference only. Set real values in Railway sealed variables, never in Git or chat.

Before enabling bets, verify all of the following from the provider account dashboard and runtime:

- Odds Comparison and Soccer v4 each have **production** entitlement.
- Record the current rolling 30-day usage separately for each product and set the matching baseline-confirmed flag only after checking provider reporting.
- Change Log is disabled. Do not set `SPORTRADAR_CHANGELOG_ENABLED=true`; code intentionally ignores that flag. Bulk snapshots remain on a 150-minute cadence and are only a selection/mapping cache: their ingestion age does not gate a ticket. Every ticket is revalidated against the documented `GET /sport_events/{sport_event_id}/sport_event_markets.json` endpoint. Require `SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS` (example: 300 seconds) and reject provider responses whose `generated_at` timestamp is missing, in the future beyond clock-skew tolerance, or older than this limit. The pre-kickoff cutoff is five minutes. Each call uses the same Redis rolling 30-day quota ledger and global request pacing as the worker. Configure `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED=true` only after provider production access and usage are confirmed, and set `SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS` to a finance/operations-approved positive reserve. The worker is capped at total quota minus this reserve; ticket checks have their own rolling reserve cap. Both caps fail closed.
- Soccer v4 Daily Summaries polling is fixed at 60 minutes. The current default lookback is two historical dates, so the minimum cadence projection is 720 current-date hourly requests + 60 historical daily requests = 780 calls/30 days before pagination. This is a separate Soccer product quota; pagination can require additional calls and Redis quota reservation remains authoritative.
- Daily Schedules are not polled separately: the official Daily Sport Event Markets feed carries `sport_event.start_time` and `sport_event.status`, which update stored event metadata. Each requested sport/date feed is reconciled only after all its pages complete; a complete empty feed also deactivates omitted events, while partial/quota-limited feeds never replace the last-known-good snapshot. Odds polling refreshes the current UTC date every 150 minutes and, when a complete coverage cache is warm, refreshes at most one future UTC date per cycle. Each future date has an independent Redis cache with an eight-day retention; a future feed replaces its cache only after every provider page completes. Existing complete cached dates remain available while a refresh is deferred. The example horizon is three future dates. With 50 target events/page size 50, one sport, 288 current-day refreshes and 90 future-date refreshes project 378 market calls + 90 daily discovery calls = 468 calls/30 days. A 90-call dedicated ticket-revalidation reserve brings the projected total to 558; with an 800-call trial ceiling and 242 calls already used, that leaves no unallocated headroom, so actual provider pagination or higher usage must reduce the horizon or polling frequency. The strict `SPORTRADAR_MAX_CALLS_PER_CYCLE` ceiling covers the current-day pages plus three discovery calls; a future-date refresh is attempted only when its coverage cache is already warm and remaining cycle budget permits it. Set `SPORTRADAR_TARGET_EVENTS` and `SPORTRADAR_MARKET_PAGE_SIZE` for the lower-bound planning projection: `ceil(targetEvents / pageSize)` pages. They do not truncate provider results. Page size 50 is a planning value; verify actual `X-Max-Results`/`X-Result` headers. Snapshot telemetry records each date, page count, returned items, cache status and reserved requests without extra API calls. Trial access may return few odds-bearing events for the current date; the future-date horizon is needed to expose upcoming fixtures without violating the same rolling quota.
- Configure explicit positive maximum stake and maximum payout.
- The Soccer result worker heartbeat and settlement worker heartbeat/status must be fresh and healthy.
- Settlement also requires `SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS` to be explicitly set to an operations-approved positive integer. The settlement worker uses the database receipt timestamp (`received_at`), not Sportradar `generated_at`, and fails closed when any leg is missing a receipt, has a future receipt, exceeds the configured age, or the limit is unset/invalid. Choose the value from the agreed result-polling and incident-recovery policy; there is intentionally no guessed default.
- The production Trial payload was reviewed: Soccer `sr:sport:1`, `sr:market:1` / `1x2`, `is_live=false`, no period specifier, and active `home`/`draw`/`away` outcomes across the observed books. Official OC Core documentation distinguishes market 1 (Soccer 1x2) from market 60 (1st-half 1x2). Migration 048 seeds this mapping as `PENDING`; migration 049 promotes it to `VERIFIED` and enables the catalog only when the exact candidate and lowercase outcome contract match. Runtime canonical outcome keys are uppercase (`HOME`/`DRAW`/`AWAY`).
- A ticket does not depend on a separate Daily Schedules or Change Log poll being current: its event schedule, status, market, bookmaker, outcome, and odds are revalidated synchronously against Sportradar at placement. It is rejected for any provider mismatch/failure, unconfirmed or replaced event, started/near-kickoff event, removed/closed/live market or outcome, changed price, exhausted dedicated revalidation quota, unverified settlement mapping, stake/payout limits, insufficient balance, or other financial/session safeguards.
- Fund `SYSTEM:SPORTSBOOK_RISK_RESERVE` through the approved finance/ledger process. Readiness requires its available balance to be at least the configured maximum single-ticket payout; insufficient reserve keeps bet acceptance disabled, and ticket-time atomic reservation remains the final safeguard.
- Apply migrations 045–050 through the normal migration runner. Migration 050 adds the reviewed-result snapshot baseline used by correction review; the predeploy verifier must require it. Previously acknowledged correction reviews without a stored baseline are deliberately re-opened with `LEGACY_REVIEW_BASELINE_MISSING` for a fresh owner check. Migration 049 promotes only the exact production-reviewed Soccer FT 1X2 mapping and stores uppercase canonical outcome keys. Do not manually skip earlier migrations. Migration 045 backfills a legacy result's local `received_at` from its latest result-revision receipt time; if no revision exists, the exact historical receipt time is unknowable and the migration timestamp is used as a conservative baseline. It never copies provider `source_updated_at` into local receipt time. Migration 046 backfills price receipt time from the local market `snapshot_at`, and legacy ticket-leg receipt time from its local `created_at`; provider timestamps remain separate.

### Settlement grading contract

- Odds Comparison Prematch v2 supplies the event/market/book/outcome identity and decimal prices; Soccer API v4 Daily Summaries supplies match status and scores. The GASTERUS settlement engine grades the accepted selection against that result contract; it does not use the AIO Socket.IO bet-calculation proxy as a settlement authority.
- The Soccer v4 contract distinguishes total match scores from `home_normaltime_score` / `away_normaltime_score` and exposes `match_status`. Full-time 1X2 grading uses the normal-time score when Sportradar provides it. If the match ends after extra time (`aet`) or penalties (`ap`) but normal-time scores are absent, the ticket is held for manual review; total extra-time/penalty scores are not silently substituted. If a `closed` result omits `match_status`, it is also held for owner review unless both normal-time scores are present; the code does not assume `match_status` is guaranteed on every payload.
- `closed` is the result-confirmed event status. `ended` means the match is over but is not confirmation; pending, abandoned, suspended, postponed and unverified results do not settle automatically. A Sportradar-confirmed cancellation grades as full `VOID` for this supported market.
- Phase-one grading is deliberately limited to full-time Soccer 1X2: each leg resolves to `WON`, `LOST` or full `VOID`. A losing leg loses the ticket; all-void parlay legs refund the stake; void legs are removed from a mixed parlay's odds product. Payout uses the odds accepted on the ticket and fixed-point arithmetic.
- Sportradar Unified Odds Feed documentation also describes `void_factor` (full/partial refund) and `dead_heat_factor` (reduced payout). Those are UOF settlement-message concepts, not fields supplied by the currently integrated Odds Comparison v2 + Soccer v4 result flow. GASTERUS must not invent these factors or assume half-win/half-loss grading from this feed. Asian Handicap, totals, DNB, half-time, partial void, half-win/half-loss, dead heat and other sports stay disabled/display-only until their exact market contracts, result inputs, grading formulas, payout calculations and regression tests are implemented.
- A provider result correction after settlement is compared with the original settlement snapshot. After owner reconciliation, the exact reviewed result snapshot is stored as a new baseline; identical subsequent polls do not reopen the same review, while a material later result change does. No automatic wallet reversal or credit is performed.

### Owner-only postponed / abandoned ticket resolution

- Soccer v4 `abandoned` events, every `postponed` event (with or without a provider `replaced_by` identifier), and ambiguous `closed` results missing both `match_status` and complete normal-time scores are queued for owner review; they are not automatically graded as a loss, win, or void. The result repository marks only still-`OPEN` tickets for the affected event with `PROVIDER_EVENT_ABANDONED`, `PROVIDER_EVENT_POSTPONED_REPLACED`, `PROVIDER_EVENT_POSTPONED`, or `PROVIDER_RESULT_MATCH_STATUS_MISSING`. Postponed events leave automatic result polling and remain in the owner-review queue instead of waiting indefinitely for a replacement ID.
- An authenticated OWNER must use the CSRF-protected `POST /api/owner/sportsbook/v2/result-reviews/:ticketId/void-refund` action, provide a reason (30–1000 characters), an evidence reference (5–500 characters), and explicitly confirm that the entire ticket is being voided and refunded. This is a full-ticket owner exception, including parlay tickets; it is not a per-leg automatic rule.
- The service locks the ticket and ticket-leg rows and reads provider result snapshots in one PostgreSQL transaction. It accepts only an `OPEN`, unsettled ticket still in the postponed/abandoned review queue, with all legs pending and at least one affected event holding a stored provider result snapshot. Other parlay legs may not yet have results because the owner explicitly confirms a full-ticket void. It rejects already settled/historical tickets and result-correction reviews.
- The member stake is credited through the existing double-entry ledger from `SYSTEM:SPORTSBOOK_HOLD`. Any unused ticket payout reserve is released from the same hold account to `SYSTEM:SPORTSBOOK_RISK_RESERVE`. Both postings use stable ticket-scoped idempotency keys. Duplicate ledger postings fail closed; they never trigger a second credit.
- Before the ticket is marked `VOID`, the transaction checks both ledger postings for two balanced entries and valid entry arithmetic, then reconciles every affected account balance against its ledger entries. If any check fails, the entire transaction rolls back.
- The same transaction marks all ticket legs `VOID`, writes an OWNER settlement revision, stores the reviewed provider snapshot, marks the ticket `VOID`, and appends an immutable audit-log record with the owner, reason, evidence reference, refund and reserve amounts, and ledger transaction IDs.
- This action cannot rewrite settled tickets, prior settlement revisions, ledger transactions, or ledger entries. No historical transaction is edited or deleted.

The following flags must remain false until every gate above is proven:

- `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED` (default off)
- `SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS` (positive, approved dedicated reserve; subtracted from worker budget)
- `SPORTSBOOK_BET_ACCEPTANCE_ENABLED`
- `SPORTSBOOK_SETTLEMENT_ENABLED`

## Market mapping policy

Only full-time Soccer 1X2 is enabled by this phase. Mapping rows must be based on the exact provider market ID, provider market name, sport ID, full-time period, and outcome types observed from the entitled account's actual Odds Comparison payloads. Do not seed guessed market IDs or names.

The server rejects:
- missing, disabled, pending, ambiguous, or non-verified mappings;
- unknown provider outcome types;
- non-full-time markets;
- changed, removed, suspended, live, started, or near-kickoff prices;
- unsupported settlement rules.

Asian Handicap, totals, Draw No Bet, half-time, player props and other sports remain display-only until their grading, void, push, correction and regression tests are implemented.

## Financial and settlement controls

- Ticket acceptance, stake debit, risk-profit reservation, ticket legs, and audit record share one PostgreSQL transaction.
- Decimal odds and payout use fixed-point integer arithmetic, not JavaScript floating-point multiplication.
- Each ticket is idempotent by member + idempotency key.
- Settlement uses row locks, `SKIP LOCKED`, unique ledger idempotency keys and one transaction.
- Losing stakes move from the sportsbook hold to clearing; winning/void payouts move from hold to the member; unused reserve returns to the risk-reserve account.
- A changed provider result after settlement is flagged for owner review. The worker blocks new bets until the owner records that financial reconciliation was completed. No automatic reversal is made.

Owner review endpoints (owner session required):
- `GET /api/owner/sportsbook/v2/result-reviews?limit=50`
- `POST /api/owner/sportsbook/v2/result-reviews/{ticketId}/acknowledge` with `{ "financiallyReconciled": true, "note": "..." }`

The acknowledgement is an audited owner attestation. Use it only after checking the provider revision and completing any required manual ledger adjustment.

Member endpoints:
- `GET /api/member/sportsbook/v2/eligibility`
- `POST /api/member/sportsbook/v2/tickets`
- `GET /api/member/sportsbook/v2/tickets?limit=20`
- `GET /api/public/sportsbook/v2/events`

## Release checklist

- [ ] All three GitHub Actions workflows pass on the exact release commit.
- [ ] Migrations 045–050 apply cleanly and schema readiness passes.
- [ ] Both Sportradar product entitlements and rolling usage baselines are confirmed.
- [ ] Real, non-mock provider requests succeed for the configured account and expected coverage.
- [ ] Confirm Change Log remains disabled in this release and no Change Log endpoint is called.
- [x] Soccer FT 1X2 mapping is verified against the actual production Trial payload and official market catalogue.
- [ ] Soccer results worker and settlement worker heartbeats are healthy.
- [ ] Risk reserve is funded and reconciled against finance records.
- [ ] Owner/member session, CSRF, ticket history, responsible-play and audit flows pass staging E2E.
- [ ] Test accepted tickets through win, loss, cancelled-event void, parlay void-leg, insufficient reserve, duplicate request, stale odds, missing result, extra-time/penalty normal-time grading, missing normal-time-score manual review, first result correction, owner acknowledgement, identical repeated polling, and a second material correction.
- [ ] Test owner review and full-ticket void/refund for abandoned, postponed-with-replacement, and postponed-without-replacement events; verify immutable audit history, balanced ledger entries, account reconciliation, idempotent duplicate rejection, and rejection of already-settled historical tickets.
- [ ] Only after staging sign-off should the owner explicitly enable betting flags and deploy. No production deployment is performed by this PR.
