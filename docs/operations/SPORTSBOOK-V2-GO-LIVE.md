# GASTERUS Sportsbook v2 — Go-live runbook

## Architecture

Sportradar Trial is the only match/market/odds/result data supplier in this design. No paid upgrade is assumed or required. The provider supplies source data; all member betting decisions, payout calculation, grading and settlement remain in GASTERUS. The provider and financial paths are deliberately separate:

1. **Odds Comparison Prematch v2 worker** imports event metadata and prices from every page of the official Daily Sport Event Markets feed, joined only by exact `sr:sport_event` URN. The worker completes pagination before publishing a snapshot. Change Log polling and separate Daily Schedules polling are disabled in this release.
2. **Soccer API v4 result worker** independently polls daily summaries for tracked events after the configured result buffer. It stores provider time separately from local receipt time. FT grading uses `home_normaltime_score` and `away_normaltime_score`; HT grading uses exactly one `sport_event_status.period_scores` entry with `type=regular_period` and `number=1`. `home_score`/`away_score` are total-match scores and may include extra time. Missing/duplicate/malformed period scores, federation-decided results, and scout-abandoned results are quarantined for manual review. Only verified `closed` results for the selected period, or provider-confirmed `cancelled`, are settleable.
3. **Member API** exposes only exact, verified FT mappings and the supported HT mappings (`sr:market:60`, `66`, `68`). HT is never accepted from client-supplied period data: the server derives `HT` from the approved provider mapping. Before opening a financial transaction, the server requests the exact Sportradar Sport Event Markets endpoint for each leg and checks event ID, confirmed schedule, not-started status, replacement status, exact market/book/outcome identity, outcome type, handicap/total line, live/removed flags, and exact decimal odds. It then re-reads the stored snapshot and mapping inside the ledger transaction. Any provider, quota, timeout, price, or snapshot failure rejects the ticket. The feature remains default-off until the configured Trial quota headroom, credentials, and all financial safety controls are explicitly verified.
4. **Settlement worker** settles only verified result contracts, using the existing GASTERUS double-entry ledger. Stake is held in `SYSTEM:SPORTSBOOK_HOLD`; potential profit is reserved from `SYSTEM:SPORTSBOOK_RISK_RESERVE`. Unused reserve is released atomically.
5. **Owner review queue** quarantines result changes received after settlement. No automatic wallet reversal or additional credit is attempted.

## Official provider contracts

- Odds Comparison Prematch v2 base: `https://api.sportradar.com/oddscomparison-prematch/{trial|production}/v2/{language}`.
- Soccer API v4 base: `https://api.sportradar.com/soccer/{trial|production}/v4/{language}`.
- Both products authenticate server-side using the `x-api-key` header.
- Prematch flow: Daily Sport Event Markets provides event metadata and market prices in the same paginated feed. The Change Log endpoint is not called by this release.
- Soccer results use Soccer v4 Daily Summaries and preserve the exact `sr:sport_event:` URN. FT uses the documented normal-time score fields; HT uses `period_scores` entry `regular_period/1`. Total scores including extra time are retained only for audit. Do not join by team names, kickoff time, or legacy `sr:match:` IDs.

Official references:
- Odds Comparison API Basics: https://developer.sportradar.com/odds/docs/oc-ig-api-basics
- OC Core Market Catalogue: https://developer.sportradar.com/odds/reference/oc-core-overview
- Odds Comparison Fundamentals (market IDs, names and line fields): https://developer.sportradar.com/odds/docs/oc-ig-fundamentals
- Sport Event Markets: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets
- Sport Event Markets Change Log: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets-change-log
- Monitoring Odds Changes: https://developer.sportradar.com/odds/docs/oc-ig-monitoring-odds-changes
- Soccer API Basics: https://developer.sportradar.com/soccer/docs/soccer-ig-api-basics
- Soccer Daily Summaries: https://developer.sportradar.com/soccer/reference/soccer-daily-summaries

## Production worker topology

The existing Railway production topology uses one combined sportsbook worker service in addition to the existing API, PostgreSQL and Redis. The combined service uses `deploy/Dockerfile.sportsbook-v2-worker`; `worker-supervisor.js` launches three isolated child processes:

| Child process | Entrypoint | Independent switch |
|---|---|---|
| Odds discovery | `backend/src/sportsbook-next/worker.js` | `SPORTRADAR_ODDS_ENABLED` |
| Soccer v4 results | `backend/src/sportsbook-next/soccer-v4-worker.js` | `SPORTRADAR_SOCCER_ENABLED` |
| GASTERUS settlement | `backend/src/sportsbook-next/settlement-worker.js` | `SPORTSBOOK_SETTLEMENT_ENABLED` |

The combined production worker must remain at one replica. The child processes have independent status/heartbeat keys and shared Redis locks/quota guards. CI also builds isolated Soccer and settlement worker images, but they are not additional Railway production services in the current topology. Enabling the feed does not enable bets; the API readiness gate independently blocks bet acceptance until every provider and financial control passes.

## Configuration gates

Use `backend/.env.sportsbook-v2.example` as a variable-name reference only. Set real values in Railway sealed variables, never in Git or chat.

Before enabling bets, verify all of the following from the provider account dashboard and runtime:

- The configured access level for Odds Comparison and Soccer v4 must be available on the provider account. GASTERUS uses **Trial** for both products; Production entitlement is not required by the GASTERUS betting or settlement engine.
- Record the current rolling 30-day usage separately for each product and set the matching baseline-confirmed flag only after checking provider reporting.
- Change Log is disabled. Do not set `SPORTRADAR_CHANGELOG_ENABLED=true`; code intentionally ignores that flag. Bulk snapshots use `SPORTSBOOK_POLL_MINUTES` and are only a selection/mapping cache. The repository default is 180 minutes; the 2026-12-03 production UI smoke record displayed 150 minutes, so the effective Railway variable—not this default—governs the live cadence: their ingestion age does not gate a ticket. Every ticket is revalidated against the documented `GET /sport_events/{sport_event_id}/sport_event_markets.json` endpoint. Require `SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS` (example: 300 seconds) and reject provider responses whose `generated_at` timestamp is missing, in the future beyond clock-skew tolerance, or older than this limit. The pre-kickoff cutoff is five minutes. Each call uses the same Redis rolling 30-day quota ledger and global request pacing as the worker. Configure `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED=true` only after the account's actual Trial access and rolling usage are confirmed, and set `SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS` to a finance/operations-approved positive reserve. The worker is capped at total quota minus this reserve; ticket checks have their own rolling reserve cap. Both caps fail closed.
- Soccer v4 Daily Summaries polling is fixed at 60 minutes. The current default lookback is two historical dates, so the minimum cadence projection is 720 current-date hourly requests + 60 historical daily requests = 780 calls/30 days before pagination. This is a separate Soccer product quota; pagination can require additional calls and Redis quota reservation remains authoritative.
- Daily Schedules are not polled separately: the official Daily Sport Event Markets feed carries `sport_event.start_time` and `sport_event.status`, which update stored event metadata. Each requested sport/date feed is reconciled only after all its pages complete; a complete empty feed also deactivates omitted events, while partial/quota-limited feeds never replace the last-known-good snapshot. The Trial configuration uses a **three-day event horizon**: the current UTC date is refreshed at the configured `SPORTSBOOK_POLL_MINUTES` interval (repository default 180 minutes; the 2026-12-03 production UI smoke record displayed 150 minutes); future dates are each cached only after complete pagination and refreshed approximately once per day, one due date per polling cycle. Cached future odds retain their original source/receipt timestamps and are never restamped as fresh when reused. A first-time horizon is populated over successive cycles, and the UI displays the number of future dates still pending. Set `SPORTRADAR_TARGET_EVENTS` and `SPORTRADAR_MARKET_PAGE_SIZE` for the planning projection: `ceil(targetEvents / pageSize)` pages per feed. With 50 target events, page size 50 and one sport, the minimum projection is 240 current-day + 90 future-date + 90 discovery = **420 Odds Comparison calls/30 days at the 180-minute default**. At a 150-minute production cadence, current-day refresh rises to 288 calls and the corresponding minimum becomes **468 calls/30 days**, before extra pages and ticket-time revalidation. The internal Odds Comparison ceiling remains 800 calls/rolling 30 days; an additional dedicated bet revalidation reserve is carved out of this same ceiling, and the provider's actual rolling usage is authoritative. The example per-cycle ceiling is 4 (one current-day page plus up to three discovery calls; a future-date refresh may use the spare cycle budget and defer discovery for that cycle). At 150 target events/page size 50, additional pages are charged dynamically and the 800-call quota guard can defer or stop a cycle; partial feeds are never published. Page size 50 is a planning value; verify actual pagination headers. Snapshot telemetry records X-Max-Results, page count, returned items and reserved requests without extra API calls.
- Configure all six positive server-side ticket limits separately: `SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR`, `SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR`, `SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR`, and `SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR`. Exactly one leg is a single; two through ten legs are mix parlay. Missing or inconsistent limit sets fail readiness closed, and the API enforces the selected type's stake and payout ceilings server-side. The configured starting values are single: IDR 10,000 minimum stake, IDR 10,000,000 maximum stake, IDR 100,000,000 maximum payout; mix parlay: IDR 10,000 minimum stake, IDR 2,000,000 maximum stake, IDR 500,000,000 maximum payout.
- The Soccer result worker heartbeat and settlement worker heartbeat/status must be fresh and healthy.
- The production Trial payload currently uses the OC US pipeline (`MARKET_ORIGIN_MAGIC_CRAWLERS`). OC US Prematch documentation lists first-half markets 60/64/66/68/69/70 for American Football/Basketball, not Soccer. OC Core documentation lists 60/64/66/68/69/70 for Soccer. OC Core is configured by Sportradar Support at API-key level; request an OC Core trial before assuming HT odds will arrive. Trial access and OC Core coverage are separate settings.
- Migration 048/049 continue to verify FT 1X2 from the exact production payload. Migration 056 seeds only HT 60/66/68 as disabled `PENDING` candidates and promotes each only after fresh, confirmed, prematch odds with a complete outcome set are persisted. The worker rechecks candidates after ingestion. The readiness endpoint and go-live verifier report FT and HT mapping counts separately; HT remains pending and unbettable if the provider feed does not supply the required odds.
- A ticket does not depend on a separate Daily Schedules or Change Log poll being current: its event schedule, status, market, bookmaker, outcome, and odds are revalidated synchronously against Sportradar at placement. It is rejected for any provider mismatch/failure, unconfirmed or replaced event, started/near-kickoff event, removed/closed/live market or outcome, changed price, exhausted dedicated revalidation quota, unverified settlement mapping, stake/payout limits, insufficient balance, or other financial/session safeguards.
- Fund `SYSTEM:SPORTSBOOK_RISK_RESERVE` through an approved double-entry ledger transfer from a verified, authorized source account. The implementation must use `postSystemTransfer()` inside `tx()`, persist equal-and-opposite `ledger_entries`, and use a stable idempotency key; never edit `ledger_accounts.current_balance` directly. Readiness covers the largest profit exposure among all configured types: `max(single.maxPayout - single.minStake, parlay.maxPayout - parlay.minStake)`. With the starting limits above this is **IDR 499,990,000**. The actual top-up is this target minus the current reserve balance, floored at zero; read the reserve using the exact `SYSTEM:SPORTSBOOK_RISK_RESERVE` account balance used by readiness. Insufficient reserve keeps bet acceptance disabled; ticket-time atomic reservation remains the final safeguard.
- Apply migrations 045–056 through the normal predeploy migration runner. Migration 050 invalidates legacy verified result projections that lack an explicit normal-time score-period marker, so they must be re-fetched or manually reviewed before settlement. Migration 049 promotes only the exact Trial-observed Soccer FT 1X2 mapping. Migration 056 adds evidence-gated HT candidates and an idempotent promoter; it does not enable HT from documentation alone. Do not manually skip earlier migrations. Migration 045 backfills a legacy result's local `received_at` from its latest result-revision receipt time; if no revision exists, the exact historical receipt time is unknowable and the migration timestamp is used as a conservative baseline. It never copies provider `source_updated_at` into local receipt time. Migration 046 backfills price receipt time from the local market `snapshot_at`, and legacy ticket-leg receipt time from its local `created_at`; provider timestamps remain separate.

The following flags must remain false until every gate above is proven:

- `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED` (default off)
- `SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS` (positive, approved dedicated reserve; subtracted from worker budget)
- `SPORTSBOOK_BET_ACCEPTANCE_ENABLED`
- `SPORTSBOOK_SETTLEMENT_ENABLED`

## Market mapping policy

The settlement evaluator and bet-acceptance path implement Soccer FT 1X2, Asian Handicap and Totals plus HT 1X2 (`sr:market:60`), HT Asian Handicap (`sr:market:66`) and HT Total (`sr:market:68`). HT market candidates are seeded `PENDING` and disabled; the migration promotes each only after observing a fresh, confirmed prematch event with a complete active outcome set from the same bookmaker (and matching absolute handicap line or total line). The provider market ID, exact market name, period, specifiers and outcome types must all match. Readiness reports FT and HT separately. Never map by market ID alone or infer provider odds from documentation.

The server rejects:
- missing, disabled, pending, ambiguous, or non-verified mappings;
- unknown provider outcome types;
- unsupported or mismatched FT/HT period mappings;
- changed, removed, suspended, live, started, or near-kickoff prices;
- unsupported settlement rules.

FT and HT Asian Handicap/Totals have evaluator, bet-acceptance contracts and regression coverage. HT market IDs 60/66/68 remain disabled until migration 056 observes valid production odds; HT Draw No Bet (64), HT team totals (69/70), combined HT/FT (47), player props and other sports remain display-only until their own grading, void, push, correction and regression tests are implemented.

## Financial and settlement controls

- Ticket acceptance, stake debit, risk-profit reservation, ticket legs, and audit record share one PostgreSQL transaction.
- Decimal odds and payout use fixed-point integer arithmetic, not JavaScript floating-point multiplication.
- Each ticket is idempotent by member + idempotency key.
- Settlement uses row locks, `SKIP LOCKED`, unique ledger idempotency keys and one transaction.
- Losing stakes move from the sportsbook hold to clearing; winning/void payouts move from hold to the member; unused reserve returns to the risk-reserve account.
- A changed provider result after settlement is flagged for owner review. The worker blocks new bets until the owner records that financial reconciliation was completed. No automatic reversal is made.

Owner review endpoints (OWNER session + CSRF required for POST):
- `GET /api/owner/sportsbook/v2/result-reviews?limit=50`
- `POST /api/owner/sportsbook/v2/result-reviews/{ticketId}/acknowledge` with `{ "financiallyReconciled": true, "note": "..." }`
- `POST /api/owner/sportsbook/v2/result-reviews/{ticketId}/void-refund` with `{ "confirmFullTicketVoid": true, "reason": "...", "evidenceReference": "..." }`

Acknowledgement persists the exact reviewed provider-result snapshot. Later identical polls do not reopen review; material changes are quarantined again. The manual void/refund path applies only to eligible OPEN tickets with abandoned/postponed events and pending legs. It voids the entire ticket (including every parlay leg), refunds the original stake from the sportsbook hold, releases unused payout reserve, verifies double-entry balances, and records a settlement revision plus audit entry. Settled/historical tickets are rejected; ledger corrections must never happen outside the audited GASTERUS ledger flow.

Member endpoints:
- `GET /api/member/sportsbook/v2/eligibility`
- `POST /api/member/sportsbook/v2/tickets`
- `GET /api/member/sportsbook/v2/tickets?limit=20`
- `GET /api/public/sportsbook/v2/events`

## Release checklist

- [ ] All three GitHub Actions workflows pass on the exact release commit.
- [ ] Migrations 045–056 apply cleanly and schema readiness passes; migration 056 leaves HT candidates pending when the feed has no valid Soccer HT odds.
- [ ] Settlement regression verifies FT normal-time scores and HT `regular_period/1` scores are used for the correct ticket period; extra-time totals are never substituted.
- [ ] Asian Handicap and Totals line tests cover whole, half and quarter lines, including `HALF_WON`, `HALF_LOST`, `PUSH` and parlay payout.
- [ ] Trial access and rolling usage baselines for both Sportradar products are confirmed separately.
- [ ] Real, non-mock provider requests succeed for the configured account and expected coverage.
- [ ] Confirm Change Log remains disabled in this release and no Change Log endpoint is called.
- [x] Soccer FT 1X2 mapping is verified against the actual production Trial payload and official market catalogue.
- [ ] Soccer results worker and settlement worker heartbeats are healthy.
- [ ] Soccer result polling is limited to ticketed event dates; recently settled ticket dates remain in a seven-day correction-watch window.
- [ ] FT market mappings for 1X2 (market 1), Asian Handicap (market 16), and Totals (market 18) are verified/enabled; HT 1X2 (60), HT Handicap (66), and HT Total (68) are enabled only after fresh complete provider odds are observed. HT Draw No Bet (64), HT team totals (69/70), combined HT/FT (47), FT Draw No Bet (11), and three-way handicap (14) remain display-only.
- [ ] Soccer quota readiness reserves calls for active ticket dates plus one new date; it must not assume 780 calls are needed when there are no active tickets.
- [ ] Risk reserve is funded and reconciled against finance records.
- [ ] Owner/member session, CSRF, ticket history, responsible-play and audit flows pass staging E2E.
- [ ] Member eligibility exposes FT and HT mapping counts/readiness separately; risk-reserve and provider-quota diagnostics remain owner-only.
- [ ] Test accepted tickets through win, loss, void, parlay void-leg, insufficient reserve, duplicate request, stale odds, missing result, corrected result and owner review scenarios.
- [ ] Run the PostgreSQL sportsbook settlement integration test against the isolated CI database; verify owner correction acknowledgement, unchanged-poll baseline, abandoned/postponed full-ticket refund, parlay leg voids, ledger reconciliation, and duplicate refund rejection.
- [ ] Only after staging sign-off should the owner explicitly enable betting flags. This PR/migration never enables real-money bet acceptance or settlement flags automatically.
