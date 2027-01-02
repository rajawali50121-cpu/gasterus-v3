# SBOBET parity verification gaps

Status: BLOCKED — no SBOBET feed contract or sanitized feed fixture is present in this repository.

## Repository evidence

- A repository-wide search for `SBOBET` finds a UI/reference occurrence in `frontend/member.html`, not a backend feed contract.
- No SBOBET provider adapter, event/market/outcome ID catalog, schema definition, or sanitized raw pre-match/live payload fixture was found.
- The current sportsbook normalization paths use Sportradar identifiers and structures (for example `sr:sport_event`, Regular v1 `odds_type_id`, and Soccer v4 timeline fields). These are not proof of SBOBET's provider-specific contract.
- No official SBOBET feed/API documentation or licensed integration sample is checked into the repository.

## What is confirmed from the current Sportradar source

Regular v1's official market catalog lists:
- `103` — `both_teams_to_score`
- `106` — `correct_score`
- `107` — `ht_ft`
- `109` — `double_chance`

The checked-in official sample demonstrates outcome shapes for Correct Score (`type` such as `1-0` and `others`) and HT/FT (`1/X`, `X/2`, etc.). Those two markets have been mapped using those documented structures.

The Regular v1 catalog does not list first/last/anytime goalscorer markets. Soccer v4 fixture/timeline data is not an odds market feed. BTTS and Double Chance market IDs/names are listed, but this repository does not contain a verified outcome sample/schema for either; their outcome aliases remain deliberately unmapped.

Official references:
- https://developer.sportradar.com/odds/v1/reference/oc-regular-overview
- https://developer.sportradar.com/sportradar-updates/changelog/odds-comparison-regular-api-2

## Required inputs to close SBOBET parity

1. Official, versioned SBOBET sportsbook feed contract and permissioned integration specification.
2. Sanitized raw pre-match and live payloads for multiple fixtures, including provider event ID, market ID, outcome/selection ID, timestamps, sequence/revision fields, and status fields.
3. Representative Asian Handicap samples including quarter lines and split-line representation, plus Over/Under quarter lines.
4. 1X2, BTTS, Correct Score, HT/FT, Double Chance, and goalscorer samples where those markets are actually offered.
5. Timeline/event samples for kickoff, goal, VAR start/end, red card, suspension, resume, ended, abandoned, and postponed states.
6. Provider-defined rules for market/outcome identity, duplicate updates, removals, voids, score periods, and settlement corrections.
7. Expected normalized output examples approved by the provider or by an authorized integration owner.

Do not infer SBOBET IDs or aliases from Sportradar IDs, common sportsbook conventions, UI labels, or another provider's schema. Until the inputs above are supplied, a 1:1 SBOBET parity claim is not supportable.
