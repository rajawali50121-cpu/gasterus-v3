# GASTERUS Soccer HT — Odds Comparison Regular v1 Feed

## Architecture boundary

Sportradar is a data supplier only. GASTERUS owns member-facing prices, market publication, risk controls, bet acceptance and settlement.

- Soccer API v4 is authoritative for fixtures, event status, timeline/incidents, period scores and verified final results.
- Odds Comparison Regular v1 is an optional, isolated odds-comparison feed. It can provide reference market observations; it is not a ticket-time price authority.
- GASTERUS internal pricing generates the final FT/HT 1X2, Asian Handicap and totals prices. Margin, liability balancing, market suspension and automatic betstop are internal.
- Ticket placement must not call Sportradar or depend on a provider price revalidation request.
- Soccer v4 remains the result source for both FT and HT. HT grading uses the first `regular_period` score (`number=1`); FT grading uses regulation-time scores.
- Regular v1 being unavailable, disabled, stale or out of quota must not disable internally priced markets or become a readiness prerequisite.

## Regular v1 feed contract

The currently configured Trial package shape is:

`https://api.sportradar.com/oddscomparison-rowt1/en/eu`

Daily schedule:

`GET /sports/{sport_id}/{date}/schedule.json?start={start}&limit={limit}`

Soccer sport ID:

`sr:sport:1`

Authentication is server-side using `x-api-key`. Never expose the key to the browser or commit a real key.

The Regular v1 Soccer HT 1X2 market is represented by Regular v1's own fields `odds_type_id=102` and `name=1x2_half_time`. Its outcomes are `home`, `draw`, and `away`; decimal prices use `odds`, and `odds_field_id` identifies the provider outcome field. Do not reinterpret Regular v1's numeric market identifier as an `sr:market` identifier.

The schedule parser is strict. It requires the documented `sport_events` root and each event's `sport_event` and `markets` objects. Unknown or partial payloads fail closed and are not published as complete feed snapshots.

## Event identity and source isolation

Regular v1 may return legacy `sr:match:{id}` event IDs. Normalize only the documented prefix to the canonical `sr:sport_event:{id}` form. Do not join by team names, kickoff time, UUID, or numeric suffix alone.

Keep Regular v1 observations source-scoped in the existing sportsbook storage model. Regular v1 reconciliation must never deactivate Soccer v4 events, internal markets, or data owned by another feed. Provider observations must not overwrite Soccer v4 event status, schedule, timeline or result fields.

The canonical cross-feed join key is the complete `sr:sport_event:{id}` URN. If Soccer v4 does not return that exact event ID, keep the result unresolved; do not fuzzy-match it.

## Quota, pacing and polling

- All Sportradar product requests pass through the shared Redis QPS limiter. Keep the global request spacing at or below 1 request per second.
- Regular v1 has its own product quota ledger and usage baseline. Never reuse Soccer v4 quota values for Regular v1.
- Polling is conservative and controlled by Regular v1 worker configuration. Do not add ticket-time provider calls or a separate ticket revalidation quota.
- On quota exhaustion, HTTP 429, malformed payload or incomplete pagination, stop the current feed cycle, preserve the last known complete snapshot and report the feed as stale/unavailable.
- Provider feed freshness is metadata for monitoring and pricing inputs; it does not authorize the provider price to become the member-facing price.

## Deployment controls

The Regular v1 worker is independently switchable with `SPORTRADAR_REGULAR_ENABLED`. It may remain disabled without blocking internal FT/HT market pricing.

The Soccer v4 workers use `SPORTRADAR_SOCCER_ENABLED`. The internal model and settlement workers have their own controls. Do not couple Regular v1 enablement to bet acceptance or settlement.

## Verification

Verify in isolated staging:

1. Soccer v4 fixture, timeline, period-score and final-result ingestion.
2. Regular v1 feed ingestion, SRID normalization, complete pagination and source isolation when the feed is enabled.
3. Shared Redis pacing and independent product quota accounting.
4. Internal FT/HT price generation, margin application, exposure/liability updates and automatic betstop.
5. Betting and atomic settlement against virtual tickets only.

No ticket-time Sportradar request is permitted. No Prematch V2 client, worker, endpoint, quota reserve, readiness condition or environment switch is part of this architecture.
