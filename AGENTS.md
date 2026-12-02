# AGENTS.md

## Project and deployment
- Repository: `rajawali50121-cpu/gasterus-v3`.
- Production Railway project: `unique-possibility`.
- API service: `gasterus-v3`.
- Odds worker: `gasterus-sportradar-free-worker`.
- Supporting services: PostgreSQL and Redis.
- Both production API and odds worker use branch `feat/sportsbook-bet-acceptance-core`.
- Do not deploy, change production settings, or merge without explicit approval.

## Sportsbook safety
- Bet acceptance is disabled; do not enable it.
- Reason: Sportradar Trial quota limits, odds polling is every 150 minutes, and the odds change log is disabled.
- Follow current official Sportradar documentation. Never guess endpoints, parameters, markets, entitlements, or quota.
- Soccer results data is not odds data.
- Default odds age limit is 180 minutes (`ODDS_MAX_AGE_MINUTES`); prematch cutoff is 5 minutes before kickoff. The freshness guard is not yet connected to the bet-acceptance path.

## Database
- Migration 042 defines:
  - `sportsbook_v2_events`
  - `sportsbook_v2_markets`
  - `sportsbook_v2_prices`
  - `sportsbook_v2_tickets`
  - `sportsbook_v2_ticket_legs`
  - `sportsbook_v2_event_results`

## Checks
- Run tests: `npm test`
- Run repository checks: `npm run check`
- Run commands from the repository root.
