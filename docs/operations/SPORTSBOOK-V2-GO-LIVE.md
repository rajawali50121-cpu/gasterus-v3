# GASTERUS Sportsbook v2 — Go-live runbook

## Architecture

Sportradar Trial is the match, baseline-market and result data supplier. No paid upgrade is assumed. Sportradar does not calculate GASTERUS member prices, accept tickets, manage liability, hold balances or settle bets. GASTERUS owns those functions end-to-end.

The sole operational PostgreSQL database is Supabase PostgreSQL 17. Railway hosts the API, combined sportsbook worker and Redis only; do not create or reference a Railway PostgreSQL service.

1. **Feed pollers** ingest Soccer API v4 fixtures, live-status/timeline and final summaries, plus Odds Comparison Prematch v2 baseline markets. Regular v1 is a separate, optional HT 1X2 baseline source. Each poller is default-off, shares the Redis global 1-QPS limiter, and has its own product quota ledger.
2. **SRID normalizer** joins only by exact `sr:sport_event` identity. Provider market ID and specifier are used only at the feed boundary. Distinct specifier lines remain distinct records; they are converted to internal `marketCode`, `periodCode` and `lineValue`.
3. **In-house pricing engine** reads only complete, fresh baseline markets. It removes bookmaker overround, aggregates fair probabilities across complete books, optionally blends the calibrated Elo/Poisson model, then applies GASTERUS margin and liability balancing. The member frontend receives only GASTERUS internal odds and internal selection IDs, never bookmaker prices.
4. **Betting API** validates the current internal market/selection version, event status, betstop, limits, wallet balance and risk reserve. Ticket, stake hold, profit reserve, exposure and ledger writes are atomic in PostgreSQL. Ticket placement does not call Sportradar.
5. **Soccer API v4 timeline worker** persists live status, score snapshots and incidents. Goal, penalty and red-card incidents trigger idempotent internal Auto-Betstop. Trial quota limits timeline refresh cadence; the current default is 120 minutes, so this is not a real-time streaming guarantee.
6. **Settlement worker** grades only verified Soccer v4 result contracts, using the existing GASTERUS double-entry ledger. FT uses normal-time score; HT uses exactly one `regular_period/1` score. Stake is held in `SYSTEM:SPORTSBOOK_HOLD`; potential profit is reserved from `SYSTEM:SPORTSBOOK_RISK_RESERVE`. Unused reserve is released atomically.
7. **Result correction review** compares later provider revisions with the exact snapshot used at settlement. A changed result opens an Owner review queue. Only the affected provider event is blocked for new bet acceptance; unrelated healthy events remain available. A financially material correction is never silently auto-reversed; it requires explicit ledger reconciliation. Provider-confirmed postponed/abandoned events have an explicit Owner void/refund workflow.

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

The target Railway topology uses one API service and one combined sportsbook worker service, backed by PostgreSQL and Redis. The combined service uses `deploy/Dockerfile.sportsbook-v2-worker`; `worker-supervisor.js` launches six isolated child processes:

| Child process | Entrypoint | Independent switch |
|---|---|---|
| Odds Comparison Prematch v2 baseline | `backend/src/sportsbook-next/worker.js` | `SPORTRADAR_ODDS_ENABLED` |
| Odds Comparison Regular v1 HT baseline | `backend/src/sportsbook-next/regular-v1-worker.js` | `SPORTRADAR_REGULAR_ENABLED` |
| Soccer v4 results | `backend/src/sportsbook-next/soccer-v4-worker.js` | `SPORTRADAR_SOCCER_ENABLED` |
| Soccer v4 fixtures/timeline | `backend/src/sportsbook-next/soccer-v4-fixture-worker.js` | `SPORTRADAR_SOCCER_ENABLED` |
| GASTERUS internal pricing/model | `backend/src/sportsbook-next/internal-model-worker.js` | `SPORTSBOOK_INTERNAL_MODEL_ENABLED` |
| GASTERUS settlement | `backend/src/sportsbook-next/settlement-worker.js` | `SPORTSBOOK_SETTLEMENT_ENABLED` |

All provider workers reserve requests through the same Redis global 1-QPS gate; Regular v1 also has an independent product quota ledger. Feed switches remain false until the account-specific Trial quota and access are verified. The combined worker must remain at one replica. Enabling a feed does not enable bets: the API readiness gate independently blocks bet acceptance until internal odds, limits, reserve, results and settlement controls pass. The Docker image explicitly keeps Odds Comparison and Regular v1 disabled by default.

## Regular v1 HT contract and safety gates

- Regular v1 is limited to Soccer `sr:sport:1`, canonical `sr:sport_event:*` identity, market `odds_type_id=102` / `1x2_half_time`, and outcomes `home`, `draw`, `away` keyed by `odds_field_id`. Decimal odds are read from `odds`. It is not an `sr:market` ID and has no Prematch v2 fallback.
- The official Regular v1 Daily Sport Schedule documentation sets `limit` to a maximum of 100 events and documents `start` as the result offset. It does not define the response headers `X-Result` or `X-Max-Results`. Production has returned `X-Result=100` while both JSON and XML bodies contain 99 events at non-zero offsets; boundary probes also showed overlapping event IDs when advancing by the body count. The worker therefore fails closed and does not publish a partial HT horizon. Do not accept 99 as 100, infer undocumented header semantics, shift offsets by array length, or deduplicate away the discrepancy. Full HT publication remains blocked until Sportradar confirms the pagination behavior or provides a supported stable retrieval method. The captured Trial page-0 sample still proves that Regular v1 returns market 102; it does not prove full pagination.
- A complete paginated response is checkpointed in Redis before database persistence so a worker restart can recover the date without another provider call. A per-date attempt marker defers another attempt for the configured 4,320-minute (72-hour) poll interval after an interrupted request; only a successfully persisted date cache can enter the baseline store.
- Regular v1 HT prices are stored as provider baseline evidence, then normalized into the same internal `SOCCER_1X2_3WAY` market with `periodCode=HT`. The public API reads only the internal market/selection rows; it never requests Sportradar and never displays provider bookmaker odds. FT and HT share the same canonical `sr:sport_event` identity, while their source products and freshness windows remain separate.
- Internal ticket placement does not call `markets.json` or revalidate a provider bookmaker price. It locks and validates the exact GASTERUS internal market/selection version, odds expiry, event state, betstop, stake/payout limits, wallet balance and liability reserve inside the PostgreSQL transaction. Provider failure cannot mutate a ticket or wallet; stale or missing internal odds reject the ticket.
- Regular v1 baseline rows require a valid response-level `generated_at`; local receipt time is never substituted for provider time. The internal baseline adapter rejects HT rows older than the configured 78-hour maximum, and the normalizer keeps Regular v1 isolated from Prematch v2. The captured Trial sample proves only that the observed Daily Schedule response contained market 102; full pagination and current account entitlement still require independent verification.
- The approved Regular v1 envelope is 480 bulk worker calls + 160 reserved safety calls + 160 internal headroom = 800 GASTERUS-managed calls per rolling 30 days. The safety reserve is not used by member ticket placement in the internal-pricing architecture. The 800-call figure is an internal GASTERUS ceiling, not a Sportradar quota claim. Before enabling, verify the Regular v1 product's actual quota and current rolling usage in provider reporting; the worker remains disabled/fail-closed without a confirmed baseline. Prematch v2 and Soccer v4 quota figures must not be copied.

## Configuration gates

Use `backend/.env.sportsbook-v2.example` as a variable-name reference only. Set real values in Railway sealed variables, never in Git or chat.

Before enabling bets, verify all of the following from the provider account dashboard and runtime:

- The configured access level for Odds Comparison and Soccer v4 must be available on the provider account. GASTERUS uses **Trial** for both products; Production entitlement is not required by the GASTERUS betting or settlement engine.
- Record the current rolling 30-day usage separately for each product and set the matching baseline-confirmed flag only after checking provider reporting.
- Prematch v2 uses `SPORTRADAR_ODDS_ENABLED` and `SPORTSBOOK_POLL_MINUTES`; Regular v1 uses its own `SPORTRADAR_REGULAR_*` settings and is disabled by default. It requires the actual Regular v1 provider quota, initial rolling usage and a confirmed baseline flag. GASTERUS computes `min(800, provider quota - initial provider usage)` and refuses startup unless the approved 800-call envelope remains available. The worker cap is 480 calls/30 days, a 160-call safety reserve is retained, and 160 calls remain as protected headroom. The four-date bulk horizon refreshes every 72 hours. Daily Schedule pages contain at most 100 events, with a safety ceiling of 12 pages/date and 48 requests/cycle. Member ticket placement does not call `markets.json`; the legacy provider revalidation switches remain false and are not part of the internal pricing path. Change Log remains unused. The product-specific quota ledger and global QPS pacing are separate from Prematch v2.
- Soccer v4 Daily Summaries polling is fixed at 60 minutes. The current default lookback is two historical dates, so the minimum cadence projection is 720 current-date hourly requests + 60 historical daily requests = 780 calls/30 days before pagination. This is a separate Soccer product quota; pagination can require additional calls and Redis quota reservation remains authoritative.
- Daily Schedules are not polled separately: the official Daily Sport Event Markets feed carries `sport_event.start_time` and `sport_event.status`. Each requested sport/date feed is reconciled only after all pages complete; partial/quota-limited feeds never replace the last-known-good snapshot. The Trial configuration uses a three-day horizon: the current UTC date refreshes every 180 minutes by default, while future dates refresh once daily. Cached future odds retain original provider and receipt timestamps and are never restamped as fresh. With 50 target events, page size 50 and one sport, the documented minimum projection is 420 Odds Comparison calls/30 days before extra pages. The baseline adapter accepts Prematch v2 rows only while provider source time is at most 6 hours old. The 800-call internal quota guard remains authoritative; partial feeds are never promoted. The shared Redis request gate enforces one provider request at a time across Odds Comparison, Regular v1 and Soccer v4.
- Configure all six positive server-side ticket limits separately: `SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR`, `SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR`, `SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR`, `SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR`, and `SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR`. Exactly one leg is a single; two through ten legs are mix parlay. Missing or inconsistent limit sets fail readiness closed, and the API enforces the selected type's stake and payout ceilings server-side. The configured starting values are single: IDR 10,000 minimum stake, IDR 10,000,000 maximum stake, IDR 100,000,000 maximum payout; mix parlay: IDR 10,000 minimum stake, IDR 2,000,000 maximum stake, IDR 500,000,000 maximum payout.
- The Soccer result worker heartbeat and settlement worker heartbeat/status must be fresh and healthy.
- The Prematch v2 Trial payload uses the OC US v2 pipeline (`MARKET_ORIGIN_MAGIC_CRAWLERS`); its Soccer feed does not contain Soccer HT market IDs 60/66/68. GASTERUS must not use OC Core or request its activation. Separately, an actual Regular v1 Trial payload was retrieved on 2026-12-11: 100 events, all 100 containing market 102 (`1x2_half_time`), 482 bookmaker-market records with home/draw/away outcomes, and response-level `generated_at`. This proves the Trial endpoint and that observed sample; it does not prove the current rolling quota/usage baseline, production worker operation, or a complete real-money ticket-to-settlement transaction.
- Migration 048/049 continue to verify FT mappings from the Prematch v2 payload. Migration 058 retires the OC Core-derived HT v2 candidates; migration 059 adds the separate Regular v1 HT mapping as `PENDING`/disabled and permits promotion only after a complete observed market with all three outcomes is persisted. Soccer v4 remains the sole result and settlement source.
- Member ticket placement validates only the current GASTERUS internal market and selection, odds version/expiry, canonical event state, betstop, limits, balance and liability reserve. It performs no provider request. Missing/stale internal baseline, inactive selection, betstop, insufficient balance or risk reserve rejects the ticket inside the atomic PostgreSQL transaction.
- Fund `SYSTEM:SPORTSBOOK_RISK_RESERVE` through an approved double-entry ledger transfer from a verified, authorized source account. The implementation must use `postSystemTransfer()` inside `tx()`, persist equal-and-opposite `ledger_entries`, and use a stable idempotency key; never edit `ledger_accounts.current_balance` directly. Readiness covers the largest profit exposure among all configured types: `max(single.maxPayout - single.minStake, parlay.maxPayout - parlay.minStake)`. With the starting limits above this is **IDR 499,990,000**. The actual top-up is this target minus the current reserve balance, floored at zero; read the reserve using the exact `SYSTEM:SPORTSBOOK_RISK_RESERVE` account balance used by readiness. Insufficient reserve keeps bet acceptance disabled; ticket-time atomic reservation remains the final safeguard.
- Apply migrations 045–062 through the normal predeploy migration runner. Migration 050 invalidates legacy verified result projections that lack an explicit normal-time score-period marker; the automatic Soccer v4 worker must fetch a valid replacement before settlement. Migration 049 promotes only the exact Trial-observed Soccer FT 1X2 mapping. Migrations 056/057 are retained as immutable history; migration 058 supersedes them by disabling their OC Core-derived HT candidates and removing their promotion functions. Migration 059 adds the separate Regular v1 HT mapping as disabled/PENDING. Migration 060 retired the previous owner-review columns; migration 061 restores the review state and queue index, and conservatively queues settled tickets with later result revisions for Owner reconciliation. Migration 062 adds an event-scoped review table so a pending ticket review blocks only the affected provider event. Do not skip earlier migrations. Migration 045 backfills a legacy result's local `received_at` from its latest result-revision receipt time; if no revision exists, the exact historical receipt time is unknowable and the migration timestamp is used as a conservative baseline. It never copies provider `source_updated_at` into local receipt time. Migration 046 backfills price receipt time from the local market `snapshot_at`, and legacy ticket-leg receipt time from its local `created_at`; provider timestamps remain separate.

The following flags must remain false until every gate above is proven:

- `SPORTRADAR_ODDS_ENABLED` and `SPORTRADAR_REGULAR_ENABLED` remain false until their product-specific Trial quota/usage is verified.
- `SPORTSBOOK_INTERNAL_MODEL_ENABLED` remains false until fresh baseline ingestion and the in-house pricing pipeline pass staging tests.
- `SPORTSBOOK_MODEL_BLEND_BPS=0` until Elo/Poisson blend weights are calibrated out-of-sample.
- Legacy `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED` remains false; the internal ticket path must not call provider ticket-time validation.
- `SPORTSBOOK_BET_ACCEPTANCE_ENABLED`
- `SPORTSBOOK_SETTLEMENT_ENABLED`

## Market mapping policy

Provider IDs exist only at the feed-normalization boundary. The internal pricing contract exposed to frontend and betting is:

| Feed source | Provider market | Internal marketCode | periodCode |
|---|---|---|---|
| Odds Comparison Prematch v2 | `sr:market:1` | `SOCCER_1X2_3WAY` | FT |
| Odds Comparison Prematch v2 | `sr:market:16` + handicap specifier | `SOCCER_ASIAN_HANDICAP_2WAY` | FT |
| Odds Comparison Prematch v2 | `sr:market:18` + total specifier | `SOCCER_TOTALS_2WAY` | FT |
| Odds Comparison Regular v1 | `odds_type_id=102` | `SOCCER_1X2_3WAY` | HT |

The internal API contract is `marketCode + periodCode + lineValue + internalMarketId + internalSelectionId`. Provider market IDs and bookmaker IDs are not frontend identities and are never sent in a member ticket. The provider market key includes the exact specifier so separate handicap/total lines cannot overwrite one another.

The baseline adapter accepts only complete, fresh books with supported outcome sets. It removes bookmaker overround per book, aggregates fair probabilities across complete books, then the GASTERUS engine applies margin and liability balancing. The Elo/Poisson model blend is configurable but defaults to zero until out-of-sample calibration is proven. No market is generated from model-only data when its required provider baseline is absent. Unknown, incomplete, removed, stale, unsupported or ambiguous markets fail closed.

FT 1X2, Asian Handicap and Totals are supported by the Prematch v2 baseline. HT 1X2 is available only through Regular v1 market 102 after complete pagination and freshness gates pass. HT Asian Handicap/Totals are not fabricated; they remain unavailable until a separately verified baseline source exists. The frontend reads only internal market codes and internal odds.

## Current gaps — not GO-LIVE approved

- A dedicated `/api/public/sportsbook/v2/live` endpoint and display-only LIVE scoreboard now expose the last-known Soccer v4 score, source timestamp, timeline events and active betstop state. It publishes no live odds and returns `bettable=false`. The 180-minute stale threshold is visible in the UI; this is a last-known snapshot, not real-time streaming.
- Soccer v4 timeline polling defaults to 120 minutes under the current Trial quota plan. The UI must display source freshness and must not imply real-time streaming.
- Odds Comparison Prematch v2 and Regular v1 pollers are wired into the existing worker supervisor but remain default-off. Do not enable them until actual product entitlement, rolling quota and usage are verified in the provider account.
- Regular v1 HT pagination remains unresolved. HT 1X2 must remain unpublished until a complete, non-overlapping date horizon is proven; a page-0 sample is not sufficient.
- The internal baseline adapter and canonical market-code contract are in the draft implementation. They still require successful CI, staging DB integration, source-freshness tests and an end-to-end internal ticket/settlement test.
- `SPORTSBOOK_MODEL_BLEND_BPS` defaults to zero. No non-zero Elo/Poisson influence is permitted until out-of-sample calibration and liability stress tests pass.
- Real-money bet acceptance remains disabled until feed, baseline pricing, betstop, shared wallet, reserve, settlement, idempotency, void/rollback, restore and auditability gates all pass.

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
- [ ] Supabase PostgreSQL 17 is the only operational database; verify a recoverable export and a tested restore before live financial traffic. Do not provision Railway PostgreSQL.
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
