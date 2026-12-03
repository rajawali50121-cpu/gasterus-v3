# Sportradar Soccer API v4 results worker

## Endpoint, timestamps and IDs
- Uses only Soccer v4 `GET /schedules/{date}/summaries.json` for tracked-event results; maximum page size is 200 and the Soccer summaries TTL is 300 seconds.
- Sends the API key in the `x-api-key` header; never in the URL.
- `generated_at` is retained as provider-generated time when present. `Last-Modified` is transport/cache metadata only and is never substituted for provider time. When `generated_at` is absent, `provider_generated_at` stays NULL and local `received_at` is stored separately; ingestion and result verification continue.
- `normalizeSportEventId` maps both `sr:match:N` and `sr:sport_event:N` to `sr:sport_event:N`; other formats are rejected. Duplicate aliases are collapsed before persistence.
- Provider `sport_event.replaced_by` and `sport_event_status.status` are retained in the per-event result payload/projection. The original tracked database ID is preserved when writing the canonicalized result.

## Pagination (one request per cycle)
- The worker stores a Redis page cursor per UTC date. The next request for an incomplete date uses `start=<cursor>` and `limit=200`.
- `X-Result` and `X-Max-Results` determine whether more pages remain. If `X-Result < X-Max-Results`, advance the cursor by the raw page result count and continue that date immediately in the next one-request worker cycle; do not wait for the date polling interval. The date is complete when `start >= X-Max-Results` or the reported result count reaches the maximum.
- A date with a non-zero cursor remains due and is selected ahead of dates waiting for their next poll interval. `LAST_SUCCESS` is written only after the date's final page. Thus a 381-result date is fetched as 200 + 181 in back-to-back one-request cycles, without imposing an hourly wait between pages.
- If result-count headers are absent, the worker falls back to page length and the advertised maximum when available; a short page ends pagination. A zero-length page before the advertised end fails closed as a pagination stall.
- Completed dates are not re-polled until the configured interval; candidate dates with no outstanding work and no due interval cause zero requests.

## Event lifecycle and candidate selection
- Candidates are tracked sportsbook events whose UTC kickoff is at least `SPORTRADAR_SOCCER_RESULT_BUFFER_MINUTES` minutes in the past (default 150), with no provider-confirmed final state.
- `closed` plus complete non-negative home/away scores is a provider-confirmed result; an optional `generated_at` is audit metadata, not a prerequisite. `ended` is not final; events without live coverage may remain `not_started` until a result is entered and remain candidates after kickoff.
- `cancelled` is a provider-confirmed terminal state, persisted with null scores and eligible for a mapped `VOID` result; it is distinct from `postponed` and `abandoned`.
- `suspended` remains a candidate.
- `postponed` with `replaced_by` stops polling the old event and records the replacement ID plus a manual-review reason. The replacement event is tracked independently under its own event ID.
- `abandoned` is not treated as final; it is excluded from automatic polling and flagged for manual review.
- A delay over 48 hours is treated by Sportradar as postponed. A continuation within 48 hours retains the event ID; a restart or continuation after more than 48 hours uses a new event ID and the old event may expose `replaced_by`.
- Candidate dates are grouped by UTC kickoff date. Only dates with candidates are eligible. The current UTC date is polled hourly; historical candidate dates are polled every 24 hours. An incomplete pagination cursor takes priority and resumes immediately; after the final page, the date returns to its hourly/daily interval. Dates with recently settled tickets remain candidates during the configured lookback so a later provider correction can be detected and quarantined even after the first final result.
- `SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS` bounds automatic polling (default 2 for trial). Older unresolved events are excluded from provider requests and surfaced with IDs/reasons for manual review.

## Quota and isolation
- The worker is disabled unless `SPORTRADAR_SOCCER_ENABLED=true`; disabled mode sends no provider requests. Enabled mode requires exactly 60-minute polling.
- Up to two requests per hourly worker cycle. The current UTC date is first priority when due; unfinished cursors are second; then the oldest due historical date. Incomplete pagination resumes in the next available request slot. The shared QPS pacer spaces requests; this is not a live-score feed.
- Two requests per cycle support the current-date hourly pull plus historical daily pulls without delaying today's due pull. Two historical dates require 720 current-date + 60 historical = 780 calls/30 days before pagination. Seven historical dates require 930. Trial default lookback is two days; increase only with verified quota.
- Uses dedicated Soccer v4 rolling 30-day quota keys, a separate lock/status/heartbeat, and per-date page cursor/last-success keys under `sportsbook:soccer-v4:`.
- Retains the shared provider-wide QPS pacer and 429 cooldown. It does not share the Odds Comparison monthly quota keys.
- Does not request Odds Comparison feeds or Live Odds. Odds Comparison discovery, parser, schedule, change-log and snapshots remain isolated.
- Result persistence is limited to the existing Soccer result projection and revision tables. No wallet, ledger, ticket, TOTO, member-bet or settlement writes are performed.

## Configuration
Do not enable until Soccer API v4 entitlement, product-specific rolling 30-day quota and current usage are verified. Configure:
- `SPORTRADAR_SOCCER_API_KEY` (or the existing server-side `SPORTRADAR_API_KEY`)
- `SPORTRADAR_ACCESS_LEVEL` (`trial` or `production`)
- `SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS` (verified Soccer product quota; trial internal cap is 800)
- `SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE` (actual current usage, not a guessed zero)
- Optional: `SPORTRADAR_SOCCER_POLL_MINUTES` (must be 60), `SPORTRADAR_SOCCER_LANGUAGE`
- Optional: `SPORTRADAR_SOCCER_RESULT_BUFFER_MINUTES` (default 150)
- Optional: `SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS` (default 2 for trial; minimum projected budget is 720 current-date hourly calls + 30 calls per historical lookback day, before extra pagination calls)

No production environment variables, Railway services, deployments, migrations or provider calls are changed by this source branch.
