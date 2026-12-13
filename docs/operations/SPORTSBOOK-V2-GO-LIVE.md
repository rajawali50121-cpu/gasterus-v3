# GASTERUS Sportsbook v2 — Go-live runbook

## Architecture

Sportradar Trial is the only match/market/odds/result data supplier in this design. No paid upgrade is assumed or required. The provider supplies source data; all member betting decisions, payout calculation, grading and settlement remain in GASTERUS. The provider and financial paths are deliberately separate:

1. **Odds Comparison Prematch v2 worker** remains the FT market/odds source and imports event metadata and prices from every page of the official Daily Sport Event Markets feed, joined only by exact `sr:sport_event` URN. **Odds Comparison Regular v1** is an independent HT 1X2 source; neither worker changes the other's market rows or active state. Change Log polling and separate Prematch v2 Daily Schedules polling are disabled.
2. **Soccer API v4 result worker** independently polls daily summaries for tracked events after the configured result buffer. It stores provider time separately from local receipt time. FT grading uses `home_normaltime_score` and `away_normaltime_score`; HT grading uses exactly one `sport_event_status.period_scores` entry with `type=regular_period` and `number=1`. `home_score`/`away_score` are total-match scores and may include extra time. Missing/duplicate/malformed period scores, federation-decided results, and scout-abandoned results remain unverified and are automatically polled again. They cannot settle until the provider returns a valid result. Provider-confirmed `cancelled` events may follow the normal void settlement rule. `abandoned` and `postponed` events are never auto-voided or auto-refunded; they enter the Owner review queue.
3. **Member API** exposes only exact, verified mappings: FT from Prematch v2 and HT 1X2 from Regular v1. OC Core-derived Soccer HT v2 candidates (60/66/68) remain retired and rejected. Before opening a financial transaction, the server revalidates the exact provider event, market, book, outcome, live/removed state and unchanged decimal odds; any provider, quota, timeout, price or snapshot failure rejects the ticket.
4. **Settlement worker** settles only verified result contracts, using the existing GASTERUS double-entry ledger. Stake is held in `SYSTEM:SPORTSBOOK_HOLD`; potential profit is reserved from `SYSTEM:SPORTSBOOK_RISK_RESERVE`. Unused reserve is released atomically.
5. **Result correction review** compares later provider revisions with the exact snapshot used at settlement. A changed result opens an Owner review queue. Only the affected provider event is blocked for new bet acceptance; unrelated healthy events remain available. If the event-review state cannot be read from PostgreSQL, acceptance fails closed globally. Acknowledgement is allowed only when the financial outcome is unchanged. A financially material correction is not silently acknowledged or auto-reversed; that ticket remains in review for explicit ledger reconciliation. The event-scoped guard blocks new bets only on the affected event, not the entire sportsbook. Provider-confirmed postponed/abandoned events have an explicit Owner void/refund workflow.

## Official provider contracts

- Odds Comparison Prematch v2 base: `https://api.sportradar.com/oddscomparison-prematch/{trial|production}/v2/{language}`.
- Soccer API v4 base: `https://api.sportradar.com/soccer/{trial|production}/v4/{language}`.
- Both products authenticate server-side using the `x-api-key` header.
- Prematch flow: Daily Sport Event Markets provides event metadata and market prices in the same paginated feed. The Change Log endpoint is not called by this release.
- Soccer results use Soccer v4 Daily Summaries and preserve the exact `sr:sport_event:` URN. FT uses the documented normal-time score fields; HT uses `period_scores` entry `regular_period/1`. Total scores including extra time are retained only for audit. Do not join by team names, kickoff time, or legacy `sr:match:` IDs.

Official references:
- Odds Comparison API Basics: https://developer.sportradar.com/odds/docs/oc-ig-api-basics
- Odds Comparison Regular v1 overview and market catalogue: https://developer.sportradar.com/odds/v1/reference/oc-regular-overview
- Odds Comparison Regular v1 Sport Event Markets endpoint: https://developer.sportradar.com/odds/v1/reference/oc-regular-sport-event-markets
- Regular v1 Daily Sport Schedule: `GET /sports/{sport_id}/{date}/schedule.json?start={start}&limit={limit}`
- Regular v1 ticket-time market revalidation: `GET /sport_events/{sport_event_id}/markets.json`
- Odds Comparison Fundamentals (market IDs, names and line fields): https://developer.sportradar.com/odds/docs/oc-ig-fundamentals
- Sport Event Markets: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets
- Sport Event Markets Change Log: https://developer.sportradar.com/odds/reference/oc-prematch-sport-event-markets-change-log
- Monitoring Odds Changes: https://developer.sportradar.com/odds/docs/oc-ig-monitoring-odds-changes
- Soccer API Basics: https://developer.sportradar.com/soccer/docs/soccer-ig-api-basics
- Soccer Daily Summaries: https://developer.sportradar.com/soccer/reference/soccer-daily-summaries

## Production worker topology

The existing Railway production topology uses one combined sportsbook worker service in addition to the existing API, PostgreSQL and Redis. The combined service uses `deploy/Dockerfile.sportsbook-v2-worker`; `worker-supervisor.js` launches four isolated child processes:

| Child process | Entrypoint | Independent switch |
|---|---|---|
| Odds discovery | `backend/src/sportsbook-next/worker.js` | `SPORTRADAR_ODDS_ENABLED` |
| Regular v1 HT schedule | `backend/src/sportsbook-next/regular-v1-worker.js` | `SPORTRADAR_REGULAR_ENABLED` |
| Soccer v4 results | `backend/src/sportsbook-next/soccer-v4-worker.js` | `SPORTRADAR_SOCCER_ENABLED` |
| GASTERUS settlement | `backend/src/sportsbook-next/settlement-worker.js` | `SPORTSBOOK_SETTLEMENT_ENABLED` |

The combined production worker must remain at one replica. The child processes have independent status/heartbeat keys and shared Redis QPS pacing; Regular v1 has its own product quota keys. CI builds the combined sportsbook, Soccer, and settlement worker images; the latter two are not additional Railway production services in the current topology. Enabling a feed does not enable bets; the API readiness gate independently blocks bet acceptance until every provider and financial control passes.

## Regular v1 HT contract and safety gates

- Regular v1 is limited to Soccer `sr:sport:1`, canonical `sr:sport_event:*` identity, market `odds_type_id=102` / `1x2_half_time`, and outcomes `home`, `draw`, `away` keyed by `odds_field_id`. Decimal odds are read from `odds`. It is not an `sr:market` ID and has no Prematch v2 fallback.
- The official Regular v1 Daily Sport Schedule documentation sets `limit` to a maximum of 100 events and documents `start` as the result offset. It does not define the response headers `X-Result` or `X-Max-Results`. Production has returned `X-Result=100` while both JSON and XML bodies contain 99 events at non-zero offsets; boundary probes also showed overlapping event IDs when advancing by the body count. The worker therefore fails closed and does not publish a partial HT horizon. Do not accept 99 as 100, infer undocumented header semantics, shift offsets by array length, or deduplicate away the discrepancy. Full HT publication remains blocked until Sportradar confirms the pagination behavior or provides a supported stable retrieval method. The captured Trial page-0 sample still proves that Regular v1 returns market 102; it does not prove full pagination.
- A complete paginated response is checkpointed in Redis before database persistence so a worker restart can recover the date without another provider call. A per-date attempt marker defers another attempt for one configured poll interval (720 minutes in the approved plan) after an interrupted request; only a successfully persisted date cache can enter the public aggregate.
- The public feed reads the internal HT snapshot only. It never requests Sportradar. It adds an HT event only when its canonical ID and scheduled time match an existing FT event; names and approximate kickoff are never used as identity fallback. The HT snapshot, market keys, quota keys, and write-side reconciliation are separate from FT Prematch v2.
- Ticket placement uses `/sport_events/{sport_event_id}/markets.json` on demand, with an atomic Redis lock and a separate exact-selection validation cache capped at 60 seconds. A cache entry is reusable only for the same event, kickoff, market, bookmaker, outcome/field ID, mapping version, and odds, and only while its `generated_at` remains within the provider freshness window. Public feed access never invokes this validation path.
- The actual Trial sample captured on 2026-12-11 was from Daily Sport Schedule and contained response-level `generated_at`; it did not include a sample of the per-event `markets.json` response. For HT Regular V1 only, the approved Trial timestamp exception requires response-level `generated_at` no older than 120 seconds, with at most 60 seconds future skew, even when market-level `last_updated` is null. This exception does not apply to FT and never substitutes local receipt time. A sanitized live `markets.json` response must confirm that root field exists in Trial; do not infer it from the Daily Schedule sample.
- The approved Regular v1 envelope is 480 bulk worker calls + 160 ticket-time revalidation calls + 160 internal headroom = 800 GASTERUS-managed calls per rolling 30 days. The worker is hard-capped at 480 and ticket revalidation at 160; neither may consume the 160-call headroom. The 800-call figure is an internal GASTERUS ceiling, not a Sportradar quota claim. Before enabling, verify the Regular v1 product's actual quota and current rolling usage in provider reporting; the worker and ticket path remain disabled/fail-closed without a confirmed baseline. Prematch v2 and Soccer v4 quota figures must not be copied.

## Configuration gates

Use `backend/.env.sportsbook-v2.example` as a variable-name reference only. Set real values in Railway sealed variables, never in Git or chat.

Before enabling bets, verify all of the following from the provider account dashboard and runtime:

- The configured access level for Odds Comparison and Soccer v4 must be available on the provider account. GASTERUS uses **Trial** for both products; Production entitlement is not required by the GASTERUS betting or settlement engine.
- Record the current rolling 30-day usage separately for each product and set the matching baseline-confirmed flag only after checking provider reporting.
- The legacy `SPORTSBOOK_POLL_MINUTES` and `SPORTSBOOK_PROVIDER_REVALIDATION_*` settings apply only to Prematch v2; they do not configure Regular v1. Regular v1 uses its own `SPORTRADAR_REGULAR_*` settings and is disabled by default. It requires `SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS`, the actual `SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE`, and a confirmed baseline flag from Regular v1 account reporting. The provider quota is not capped at 800; GASTERUS computes `min(800, provider quota - initial provider usage)` and refuses startup unless the full 800-call envelope remains available. The worker cap is 480 calls/30 days, ticket-time revalidation reserve is 160 calls/30 days, and 160 calls remain as protected headroom. The four-date bulk horizon refreshes every 72 hours. Daily Schedule pages contain at most 100 events, with a safety ceiling of 12 pages/date and 48 requests/cycle. The on-demand endpoint is `GET /sport_events/{sport_event_id}/markets.json`; `response.generated_at` must be no more than 120 seconds old and no more than 60 seconds in the future. Change Log remains unused. The product-specific quota ledger and global QPS pacing are separate from Prematch v2.
- Soccer v4 Daily Summaries polling is fixed at 60 minutes. The current default lookback is two historical dates, so the minimum cadence projection is 720 current-date hourly requests + 60 historical daily requests = 780 calls/30 days before pagination. This is a separate Soccer product quota; pagination can require additional calls and Redis quota reservation remains authoritative.
- Daily Schedules are not polled separately: the official Daily Sport Event Markets feed carries `sport_event.start_time` and `sport_event.status`, which update stored event metadata. Each requested sport/date feed is reconciled only after all its pages complete; a complete empty feed also deactivates omitted events, while partial/quota-limited feeds never replace the last-known-good snapshot. The Trial configuration uses a **three-day event horizon**: the current UTC date is refreshed at the configured `SPORTSBOOK_POLL_MINUTES` interval (repository default 180 minutes; the 2026-12-03 production UI smoke record displayed 150 minutes); future dates are each cached only after complete pagination and refreshed approximately once per day, one due date per polling cycle. Cached future odds retain their original source/receipt timestamps and are never restamped as fresh when reused. A first-time horizon is populated over successive cycles, and the UI displays the number of future dates still pending. Set `SPORTRADAR_TARGET_EVENTS` and `SPORTRADAR_MARKET_PAGE_SIZE` for the planning projection: `ceil(targetEvents / pageSize)` pages per feed. With 50 target events, page size 50 and one sport, the minimum projection is 240 current-day + 90 future-date + 90 discovery = **420 Odds Comparison calls/30 days at the 180-minute default**. At a 150-minute production cadence, current-day refresh rises to 288 calls and the corresponding minimum becomes **468 calls/30 days**, before extra pages and ticket-time revalidation. The internal Odds Comparison ceiling remains 800 calls/rolling 30 days; an additional dedicated bet revalidation reserve is carved out of this same ceiling, and the provider's actual rolling usage is authoritative. The example per-cycle ceiling is 4 (one current-day page plus up to three discovery calls; a future-date refresh may use the spare cycle budget and defer discovery for that cycle). At 150 target events/page size 50, additional pages are charged dynamically and the 800-call quota guard can defer or stop a cycle; partial feeds are never published. Page size 50 is a planning value; verify actual pagination headers. Snapshot telemetry records X-Max-Results, page count, returned items and reserved requests without extra API calls.
- Configure all six positive server-side ticket limits separately: `SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR`, `SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR`, `SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR`, and `SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR`. Exactly one leg is a single; two through ten legs are mix parlay. Missing or inconsistent limit sets fail readiness closed, and the API enforces the selected type's stake and payout ceilings server-side. The configured starting values are single: IDR 10,000 minimum stake, IDR 10,000,000 maximum stake, IDR 100,000,000 maximum payout; mix parlay: IDR 10,000 minimum stake, IDR 2,000,000 maximum stake, IDR 500,000,000 maximum payout.
- The Soccer result worker heartbeat and settlement worker heartbeat/status must be fresh and healthy.
- The Prematch v2 Trial payload uses the OC US v2 pipeline (`MARKET_ORIGIN_MAGIC_CRAWLERS`); its Soccer feed does not contain Soccer HT market IDs 60/66/68. GASTERUS must not use OC Core or request its activation. Separately, an actual Regular v1 Trial payload was retrieved on 2026-12-11: 100 events, all 100 containing market 102 (`1x2_half_time`), 482 bookmaker-market records with home/draw/away outcomes, and response-level `generated_at`. This proves the Trial endpoint and that observed sample; it does not prove the current rolling quota/usage baseline, production worker operation, or a complete real-money ticket-to-settlement transaction.
- Migration 048/049 continue to verify FT mappings from the Prematch v2 payload. Migration 058 retires the OC Core-derived HT v2 candidates; migration 059 adds the separate Regular v1 HT mapping as `PENDING`/disabled and permits promotion only after a complete observed market with all three outcomes is persisted. Soccer v4 remains the sole result and settlement source.
- A ticket does not depend on a separate Daily Schedules or Change Log poll being current: its event schedule, status, market, bookmaker, outcome, and odds are revalidated synchronously against Sportradar at placement. It is rejected for any provider mismatch/failure, unconfirmed or replaced event, started/near-kickoff event, removed/closed/live market or outcome, changed price, exhausted dedicated revalidation quota, unverified settlement mapping, stake/payout limits, insufficient balance, or other financial/session safeguards.
- Fund `SYSTEM:SPORTSBOOK_RISK_RESERVE` through an approved double-entry ledger transfer from a verified, authorized source account. The implementation must use `postSystemTransfer()` inside `tx()`, persist equal-and-opposite `ledger_entries`, and use a stable idempotency key; never edit `ledger_accounts.current_balance` directly. Readiness covers the largest profit exposure among all configured types: `max(single.maxPayout - single.minStake, parlay.maxPayout - parlay.minStake)`. With the starting limits above this is **IDR 499,990,000**. The actual top-up is this target minus the current reserve balance, floored at zero; read the reserve using the exact `SYSTEM:SPORTSBOOK_RISK_RESERVE` account balance used by readiness. Insufficient reserve keeps bet acceptance disabled; ticket-time atomic reservation remains the final safeguard.
- Apply migrations 045–062 through the normal predeploy migration runner. Migration 050 invalidates legacy verified result projections that lack an explicit normal-time score-period marker; the automatic Soccer v4 worker must fetch a valid replacement before settlement. Migration 049 promotes only the exact Trial-observed Soccer FT 1X2 mapping. Migrations 056/057 are retained as immutable history; migration 058 supersedes them by disabling their OC Core-derived HT candidates and removing their promotion functions. Migration 059 adds the separate Regular v1 HT mapping as disabled/PENDING. Migration 060 retired the previous owner-review columns; migration 061 restores the review state and queue index, and conservatively queues settled tickets with later result revisions for Owner reconciliation. Migration 062 adds an event-scoped review table so a pending ticket review blocks only the affected provider event. Do not skip earlier migrations. Migration 045 backfills a legacy result's local `received_at` from its latest result-revision receipt time; if no revision exists, the exact historical receipt time is unknowable and the migration timestamp is used as a conservative baseline. It never copies provider `source_updated_at` into local receipt time. Migration 046 backfills price receipt time from the local market `snapshot_at`, and legacy ticket-leg receipt time from its local `created_at`; provider timestamps remain separate.

The following flags must remain false until every gate above is proven:

- `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED` (default off)
- `SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS` (positive, approved dedicated reserve; subtracted from worker budget)
- `SPORTSBOOK_BET_ACCEPTANCE_ENABLED`
- `SPORTSBOOK_SETTLEMENT_ENABLED`

## Market mapping policy

Prematch v2 continues to support verified Soccer FT 1X2, Asian Handicap and Totals. OC Core-derived HT IDs 60/66/68 remain retired. Regular v1 is a separate HT 1X2 (`odds_type_id=102`) source and must never be treated as an `sr:market` ID. Migration 059 and source code keep HT mapping disabled until observed payload verification; production betting remains blocked until product entitlement, actual quota/usage, ticket-time validation, and Soccer v4 settlement are independently verified.

The server rejects:
- missing, disabled, pending, ambiguous, or non-verified mappings;
- unknown provider outcome types;
- unsupported or mismatched FT/HT period mappings;
- changed, removed, suspended, live, started, or near-kickoff prices;
- unsupported settlement rules.

FT Asian Handicap/Totals have evaluator, bet-acceptance contracts and regression coverage. HT settlement evaluation remains available for existing ticket legs, but new Soccer HT odds are not bettable on the current v2 source. HT markets from any future source require a separate exact provider contract and regression suite before activation.

## Financial and settlement controls

- Ticket acceptance, stake debit, risk-profit reservation, ticket legs, and audit record share one PostgreSQL transaction.
- Decimal odds and payout use fixed-point integer arithmetic, not JavaScript floating-point multiplication.
- Each ticket is idempotent by member + idempotency key.
- Settlement uses row locks, `SKIP LOCKED`, unique ledger idempotency keys and one transaction.
- Losing stakes move from the sportsbook hold to clearing; winning/void payouts move from hold to the member; unused reserve returns to the risk-reserve account.
- A provider result change received after settlement is compared with the snapshot captured by the settlement revision. Changed results enter the Owner review queue; the system does not silently reopen a ticket or mutate a completed ledger transaction. An Owner may acknowledge a correction only when the financial result is unchanged. Financially material corrections remain blocked at ticket level until ledger reconciliation is explicitly completed; only the affected provider event is blocked for new bets. Provider-confirmed abandoned/postponed events remain OPEN in the Owner queue. Manual refund is available only for an OPEN ticket whose every leg has a verified provider status of abandoned/postponed and whose full-ticket refund is explicitly confirmed by Owner. Refund, reserve release, ticket status, settlement revision, and audit record commit atomically with stable ledger idempotency keys. Owner endpoints: `GET /api/owner/sportsbook/v2/result-reviews`, `POST /api/owner/sportsbook/v2/result-reviews/{id}/acknowledge`, and `POST /api/owner/sportsbook/v2/result-reviews/{id}/void-refund`.

Member endpoints:
- `GET /api/member/sportsbook/v2/eligibility`
- `POST /api/member/sportsbook/v2/tickets`
- `GET /api/member/sportsbook/v2/tickets?limit=20`
- `GET /api/public/sportsbook/v2/events`

## Release checklist

- [ ] PostgreSQL has a verified restore point and a tested restore path before any production schema migration.
- [ ] The Railway-managed PostgreSQL image is on a patched release for CVE-2026-116328 (18.7 or later within major version 18); verify the managed auto-update completed.
- [ ] Live quota readiness projects the next 30-day workload against the global cap: current unclassified usage + projected worker demand + the full ticket-time revalidation reserve. Current rolling worker and ticket calls must not be counted twice; runtime reservations still enforce the global ceiling and preserve the live revalidation reserve.
- [ ] The live FT polling/horizon projection fits the actual remaining rolling budget without changing the confirmed provider baseline or exceeding the 800-call internal ceiling.
- [ ] Regular v1 pagination is complete and provider-confirmed before enabling HT. If the provider discrepancy remains, HT stays disabled and must not be represented as available.
- [ ] All GitHub Actions workflows pass on the exact release commit, including a build of `deploy/Dockerfile.sportsbook-v2-worker`.
- [ ] Migrations 045–062 apply cleanly and schema readiness passes; migration 058 keeps all OC Core-derived v2 HT mappings disabled, migration 059 leaves Regular v1 HT pending until a complete observed market is verified, migration 061 restores the Owner correction-review queue, and migration 062 verifies the event-scoped review guard table and index.
- [ ] Settlement regression verifies FT normal-time scores and HT `regular_period/1` scores are used for the correct ticket period; extra-time totals are never substituted.
- [ ] Asian Handicap and Totals line tests cover whole, half and quarter lines, including `HALF_WON`, `HALF_LOST`, `PUSH` and parlay payout.
- [ ] Trial access and rolling usage baselines for both Sportradar products are confirmed separately.
- [ ] Real, non-mock provider requests succeed for the configured account and expected coverage.
- [ ] Confirm Change Log remains disabled in this release and no Change Log endpoint is called.
- [x] Soccer FT 1X2 mapping is verified against the actual production Trial payload and official market catalogue.
- [ ] Soccer results worker and settlement worker heartbeats are healthy.
- [ ] Soccer result polling is limited to ticketed event dates; recently settled ticket dates remain in a seven-day correction-watch window.
- [ ] FT market mappings for 1X2 (market 1), Asian Handicap (market 16), and Totals (market 18) are verified/enabled. OC Core-derived Soccer HT v2 IDs 60/66/68 must remain disabled. Regular v1 HT mapping must be observed and verified independently.
- [ ] Regular v1 product entitlement and actual rolling usage are confirmed. The internal 800-call ceiling is not treated as provider quota; the baseline is not guessed or defaulted to zero.
- [ ] Soccer quota readiness reserves calls for active ticket dates plus one new date; it must not assume 780 calls are needed when there are no active tickets.
- [ ] Risk reserve is funded and reconciled against finance records.
- [ ] Owner/member session, CSRF, ticket history, responsible-play and audit flows pass isolated CI/integration tests. No paid staging environment is required.
- [ ] Member eligibility exposes FT and HT mapping counts/readiness separately; risk-reserve and provider-quota diagnostics remain owner-only.
- [ ] Test accepted tickets through win, loss, void, parlay void-leg, insufficient reserve, duplicate request, stale odds, missing/unverified result automatic retry, Owner-reviewed abandoned/postponed manual refund only after all ticket legs are verified, and changed-result detection.
- [ ] Run the PostgreSQL sportsbook settlement integration test against the isolated CI database; verify automatic FT/HT settlement for normal final results, no automatic abandoned/postponed void or refund, event-scoped acceptance blocking, Owner acknowledgement only for unchanged status/payout, Owner manual refund for OPEN tickets with every leg verified, ledger reconciliation, and duplicate settlement prevention.
- [ ] Only after backup/restore protection, provider coverage, verified mappings, risk reserve, result-correction review, and full ticket/ledger/settlement tests are proven should the Owner explicitly enable betting flags. This PR/migration never enables real-money bet acceptance or settlement flags automatically.
