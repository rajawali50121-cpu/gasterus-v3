# GASTERUS Soccer HT — Odds Comparison Regular v1

## Scope and safety

This integration uses the existing Sportradar Trial account and GASTERUS-owned ticket/settlement engine. It does not require a paid Sportradar product, a new Railway service, a paid staging environment, or Mapping API access.

- FT remains on Odds Comparison Prematch v2.
- HT odds are isolated under provider product \`oddscomparison-regular-v1\`.
- Soccer API v4 remains the result source for both FT and HT.
- HT settlement uses the existing Soccer v4 \`regular_period\`, \`number=1\` evaluator.
- The Regular v1 worker is default-off and must remain off until its own product quota baseline and actual rolling usage have been recorded.
- Regular v1 cache, quota, heartbeat, event markets and prices are source-scoped. FT rows must never be deactivated by Regular v1 reconciliation and Regular v1 rows must never be deactivated by Prematch v2 reconciliation.

## Provider contract

Regular v1 base URL for the currently audited Trial configuration:

\`https://api.sportradar.com/oddscomparison-rowt1/en/eu\`

Daily schedule:

\`GET /sports/{sport_id}/{date}/schedule.json?start={start}&limit={limit}\`

Soccer sport ID:

\`sr:sport:1\`

Per-event market revalidation:

\`GET /sport_events/{sport_event_id}/markets.json\`

Authentication remains server-side using \`x-api-key\`.

The Soccer HT 1X2 market is identified by the Regular v1 fields \`odds_type_id=102\` and \`name=1x2_half_time\`. Its three outcome types are \`home\`, \`draw\`, and \`away\`; the decimal price is \`odds\`, and \`odds_field_id\` is retained as the outcome field identity. Do not convert market ID 102 into an \`sr:market\` URN.

The endpoint schema is intentionally parsed strictly. The daily schedule parser requires the documented \`sport_events\` root and each item’s \`sport_event\` and \`markets\`. Unknown/partial shapes stop the cycle and are not persisted.

## Event identity

Regular v1 may return legacy \`sr:match:{id}\` event IDs. The integration uses the existing \`normalizeSportEventId()\` helper to canonicalize them to \`sr:sport_event:{id}\`, which is the form used by Soccer v4 and the GASTERUS event tables.

No team-name, kickoff-time, or UUID fuzzy matching is used. Invalid IDs and malformed replacement IDs fail closed.

## Source isolation

HT market keys are namespaced:

\`regular-v1:102|1x2_half_time\`

Regular v1 writes only that namespace in \`sportsbook_v2_markets\` and \`sportsbook_v2_prices\`. The V2 repository’s per-event and date-scope deactivation statements explicitly exclude that namespace.

Regular v1 event-specific metadata is stored under \`sportsbook_v2_events.provider_payload.regularV1\`. It must not overwrite Prematch v2 event status, schedule or provider payload fields.

Migration \`059_sportsbook_regular_v1_ht_1x2_mapping.sql\` seeds one disabled \`PENDING\` mapping for the provider product, market ID, market name, period and three outcomes. Its promotion function enables the mapping only after an active, prematch Regular v1 payload contains the complete home/draw/away outcome set for a bookmaker. It is idempotent after promotion.

## Freshness and ticket acceptance

Regular v1 Sport Event Markets responses are revalidated synchronously before any ticket transaction begins. Under the Trial contract used here, ticket freshness is gated by the response-level \`generated_at\`; market-level \`last_updated\` may be absent and is not substituted with local receipt time.

The Trial payload may omit market-level `last_updated`; this field is not used as a ticket gate. Bulk Schedule `generated_at` is retained separately for display provenance. Ticket-time revalidation calls `/sport_events/{sport_event_id}/markets.json` and requires response-level `generated_at` to be valid, no more than 60 seconds in the future, and no older than 120 seconds. Local receipt time is never substituted. Event ID, scheduled time, confirmed prematch status, market ID/name, bookmaker, outcome field ID/type and unchanged decimal odds must all match the stored selection.

Public HT odds come from the daily bulk snapshot and may be up to 26 hours old; they are eligible for display/selection only while the bulk snapshot and worker status remain within that window. This does not authorize acceptance at the displayed price: ticket creation always performs a separate on-demand `markets.json` revalidation with the 120-second `generated_at` gate. FT freshness and ticket-time checks remain unchanged.

## Trial quota plan

Regular v1 quota accounting is independent from Prematch v2 and Soccer v4. Its request pacer delegates to the existing shared Redis QPS limiter, so all Sportradar product requests share one spacing/cooldown mechanism.

Defaults for planning only:

- Bulk refresh interval: once per 24 hours for the current UTC date.
- Future date horizon: 3 dates; each future date is refreshed once daily.
- Page size: 100 events, maximum documented.
- Safety limit: 2 pages per date; incomplete results are never published.
- Worker cycle cap: 8 requests (four dates × two pages).
- Ticket-time `markets.json` revalidation reserve: 120 calls per rolling 30 days.
- Internal Trial ceiling: 800 calls per rolling 30 days.

Worst-case bulk worker forecast:

`(30 current-date refreshes + 90 future-date refreshes) × 2 pages = 240 worker calls/30 days`

Including the 120-call ticket revalidation reserve gives 360 calls, leaving 440 calls of the 800-call GASTERUS internal budget unused. This is a forecast, not proof of available account quota.

The actual provider quota is configured separately as \`SPORTRADAR_REGULAR_PROVIDER_QUOTA_PER_30_DAYS\`; it may be greater or smaller than 800 and must come from Regular v1 account reporting. \`SPORTRADAR_REGULAR_INITIAL_30_DAY_USAGE\` records the provider's already-consumed rolling usage. At startup, GASTERUS computes its effective managed budget as the smaller of 800 and the provider quota remaining after that baseline. The 120-call ticket reserve is carved out of that effective budget; worker calls are limited to the remainder. Configuration is rejected unless the effective budget covers at least 240 worker calls plus the 120-call ticket reserve. This is a planning check, not evidence of entitlement or live endpoint access.

Required Railway sealed variables are listed in \`backend/.env.sportsbook-v2.example\` under “Odds Comparison Regular v1”. Configure the provider quota, initial rolling usage and baseline-confirmed flag from the same product's account reporting. Never copy the Prematch v2 quota or Soccer v4 quota into Regular v1 variables. If the provider's remaining quota cannot support the 240-call worker forecast plus the 120-call ticket reserve, Regular v1 remains disabled.

## Deployment sequence

1. Review and test the isolated GitHub branch.
2. Apply migration 059 through the existing numeric migration runner only after approval.
3. Record actual Regular v1 Trial quota and usage in Railway sealed variables; keep \`SPORTRADAR_REGULAR_ENABLED=false\` until that evidence exists.
4. Enable the Regular v1 worker only after the quota baseline is confirmed. This does not enable betting by itself.
5. Verify once-daily Regular v1 bulk heartbeat, complete schedule pagination, HT mapping count, and on-demand ticket-time `generated_at <= 120 seconds` revalidation.
6. Verify FT remains unchanged; verify HT bet revalidation and Soccer v4 HT settlement end-to-end.
7. Only then consider changing the production betting switches under the normal financial readiness gate.

No production variables, migrations, service settings, DNS records, Pages deployment settings or deployments are changed by this branch alone.


## Cross-feed event identity

The canonical join key is the complete Soccer SR event URN, not its numeric suffix alone.

- Soccer API ID Handling states Soccer uses SR IDs and that its Odds APIs also use the SR ID system.
- Odds Comparison ID Handling states event IDs are consistent across Odds Comparison packages, and older Odds Comparison URLs use the \`sr:match:\` prefix for the same event identifier. The canonical current form is \`sr:sport_event:\`.
- The integration calls the existing \`normalizeSportEventId()\` helper only to canonicalize the documented legacy prefix. It does not match by team names, kickoff time, or numeric suffix across different ID families.
- The exact canonical \`sr:sport_event:\` URN is stored on the ticket leg and used by Soccer v4 result ingestion. If Soccer v4 does not return that exact event ID, the result remains unavailable and the ticket cannot be graded automatically; no fallback event match is attempted.

Official references:
- Soccer API v4 ID Handling: https://developer.sportradar.com/soccer/docs/soccer-ig-id-handling
- Odds Comparison ID Handling: https://developer.sportradar.com/odds/docs/oc-ig-id-handling
