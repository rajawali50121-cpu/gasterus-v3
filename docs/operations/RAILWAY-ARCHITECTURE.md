# Railway Architecture

## Production release topology

As recorded on 2026-12-03, the existing Railway production project `unique-possibility` runs the GASTERUS sportsbook release candidate from `feat/sportsbook-bet-acceptance-core` (PR #106, candidate commit `20fdf8e9c9ac671b606bfd4f849abfdde5920f75`). The API and combined sportsbook worker are each configured for one production replica.

| Railway service | Responsibility |
|---|---|
| `gasterus-v3` | Public API, member/admin APIs, authentication, responsible-play, wallet and double-entry ledger |
| `gasterus-sportradar-free-worker` | One combined supervisor for Odds Comparison discovery, Soccer API v4 results and GASTERUS settlement |
| `Postgres` | Durable application, sportsbook ticket, result and financial records |
| `Redis` | Cache, locks, quotas, pacing, worker status and heartbeats |
| `gasterus-db-migration` | Existing migration service/tooling; migrations run through the reviewed release path |

The combined worker uses `deploy/Dockerfile.sportsbook-v2-worker`; `worker-supervisor.js` starts the odds, Soccer v4 result and GASTERUS settlement child processes with independent switches and heartbeats. Keep the production worker at one replica. CI may build isolated worker images, but they are not additional Railway production services in this topology.

During the release, Cloudflare Pages and Railway are temporarily pinned to the same feature branch so the deployed frontend and backend stay aligned. Do not switch either production source back to `master` until PR #106 has been synchronized, validated and merged; then restore the Pages production branch to `master`.

## Sportradar data and betting boundary

Sportradar Trial is the source for match, prematch market, odds and Soccer result data. GASTERUS owns member eligibility, bet acceptance, stake debit, payout calculation, grading, wallet posting and settlement. No paid Sportradar upgrade, Change Log polling, UOF/AMQP, Live Odds, player props or external settlement service is assumed.

- Odds Comparison Prematch v2 is consumed server-side with `x-api-key`; credentials remain in Railway sealed variables.
- The worker consumes the paginated Daily Sport Event Markets feed and only publishes complete snapshots. It preserves exact `sr:sport_event` identifiers, market/book/outcome identity, line/specifier and source timestamps.
- Current-day feed polling is controlled by `SPORTSBOOK_POLL_MINUTES` (repository default 180 minutes). The 2026-12-03 production frontend smoke record displayed 150 minutes; the effective Railway value is authoritative. Future-date feeds are cached only after complete pagination and refreshed one due date per cycle.
- Change Log and separate Daily Schedules polling are disabled. Trial quota usage is capped internally at 800 Odds Comparison calls per rolling 30 days; Soccer v4 has its own separate rolling quota. Every outbound request reserves from its Redis quota ledger and the shared 1.1-second pacer. HTTP 429 stops the cycle and honors `Retry-After`; no hidden retry loop or provider fallback is allowed.
- Soccer API v4 Daily Summaries supply result data independently of Odds Comparison. FT settlement uses normal-time scores; HT settlement uses exactly one `regular_period` score with `number=1`; extra-time-inclusive scores are retained only for audit. Results requiring review are quarantined.
- Before every ticket, the API synchronously revalidates the exact event's Sport Event Markets endpoint and checks a fresh `generated_at`, event status/schedule, market, book, outcome, line and unchanged decimal price. Provider errors, stale/missing timestamps, quota exhaustion or any mismatch reject the ticket.
- Stored snapshots are selection/mapping references, not the ticket freshness authority. The ingestion age of an otherwise complete snapshot does not replace the synchronous provider check.
- Production logs identify the current Odds Comparison v2 key as OC US (`MARKET_ORIGIN_MAGIC_CRAWLERS`). Soccer HT market IDs 60/66/68 belong to the Core catalogue and are not supplied by this key. GASTERUS must not request, configure, or depend on OC Core. The separate legacy Odds Comparison Regular v1 documentation lists Soccer `1x2_half_time` as `odds_type_id=102`; its endpoint is a different API contract and is not yet integrated or entitlement-verified for this key.

## Market and settlement controls

Verified Soccer FT 1X2, Asian Handicap and Totals contracts are implemented. OC Core-derived Soccer HT v2 candidates (market IDs 60/66/68) are retired and cannot be used for new bets. Soccer API v4 HT period scores and the HT settlement evaluator remain intact for historical/previously accepted ticket legs. The documented Regular v1 HT 1X2 market (`odds_type_id=102`) is a separate potential source; it must not be treated as a v2 `sr:market` ID and is not bettable until a dedicated v1 ingestion, mapping, and ticket-time revalidation path is implemented and verified.

Bet acceptance and settlement use the existing GASTERUS PostgreSQL ledger. Stake is held in `SYSTEM:SPORTSBOOK_HOLD`; potential profit is reserved atomically from `SYSTEM:SPORTSBOOK_RISK_RESERVE`. With the current IDR 10,000 minimum stake and IDR 5,000,000,000 maximum payout, the readiness reserve threshold is IDR 4,999,990,000. Insufficient reserve keeps bet acceptance disabled. Do not bypass this gate or fabricate reserve funds.

Ticket creation revalidates provider prices before the transaction, re-reads the exact selection in the ledger transaction, and commits ticket legs, member debit, profit reservation and audit record atomically. Settlement uses idempotent double-entry transfers, row locking and owner review for post-settlement result corrections. No automatic wallet reversal is performed for changed results.

## Release safety

- Keep `SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED`, `SPORTSBOOK_BET_ACCEPTANCE_ENABLED` and `SPORTSBOOK_SETTLEMENT_ENABLED` off until Trial quota baselines, provider mappings, heartbeats, stake/payout limits and finance-approved risk reserve are verified.
- Public odds/feed availability does not imply that real-money bet acceptance is enabled.
- Do not change Railway source branches, environment variables, worker replicas or financial ledger balances outside the reviewed release procedure.
