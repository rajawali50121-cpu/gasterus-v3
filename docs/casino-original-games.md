# GASTERUS Original Casino — implementation status

## Product direction
Build original GASTERUS games with a consistent lobby and game-session contract. The first vertical slice is an original 5-reel × 3-row slot called **Fortune of the Archipelago**. It follows common slot conventions; it does not copy BetNex/provider code, art, audio, branding or proprietary game math.

## Game catalogue and status

| Category | Planned scope | Status |
|---|---|---|
| Slots | Original reel slots, wild/scatter, bonus/free-spin features and multiple themes | **In progress — first demo engine added** |
| Fishing | Fish shooting, weapon tiers and boss encounters | Planned |
| Crash | Server-authoritative multiplier rounds and cash-out lifecycle | Planned |
| Arcade | Original instant-play and skill games | Planned |
| Table games | Roulette, baccarat, blackjack and Sic Bo | Planned |
| Live casino | Licensed provider integration only | External provider dependency |

Planned games must not be displayed as available until their engine, persistence, tests and UI are implemented.

## First vertical slice
- Server generates five reel stops with Node.js `crypto.randomInt`.
- Engine resolves 20 paylines, wild substitutions and scatter payouts.
- Spins require a member session, CSRF validation and Redis rate limiting.
- Each spin is persisted in PostgreSQL under a member-scoped UUID idempotency key.
- Replaying the same request returns the stored result; reusing the key with a different stake is rejected.
- The page is explicitly demo-only. It does not debit or credit the member wallet.
- The migration stores demo rounds only and restricts deletion through member foreign keys.

## Money and release gates
Real-money play is **not implemented or enabled** by this vertical slice. Do not connect it to the member ledger merely by removing a feature flag. Before real-money support, separately design and review atomic stake debit + payout credit, system-account liquidity/risk limits, idempotent settlement, maximum exposure, cancellation/timeout handling, ledger reconciliation, responsible-play limits and audit retention. The existing wallet callback is for a third-party provider contract and is not assumed to be a safe local-game settlement API.

RTP is marked **NOT CERTIFIED**. A deterministic simulation utility is included: run `node backend/scripts/simulate-original-slot.mjs --spins=1000000 --seed=20261224`. It reports RTP, hit frequency, standard deviation and maximum observed payout for the chosen seed. A simulation is an estimate, not certification; no RTP, volatility, hit-rate, max-win or fairness claim may be made until independent reproducible simulation, math review and release approval are complete.

## Release gates
1. Complete game math and documented paytable; run reproducible simulations and report RTP, hit frequency, volatility, max payout and confidence intervals.
2. Add free-spin/bonus state machine and prove it cannot be replayed or duplicated.
3. Complete mobile/desktop visual and interaction QA.
4. Run unit, API, PostgreSQL integration, concurrency and failure-recovery tests on isolated local/staging data only.
5. Obtain legal/licensing review before any real-money release.
6. Keep production money mode disabled until every gate is independently verified.

## Explicit non-goals
- No change to sportsbook odds, fixtures, tickets, acceptance, settlement or worker behavior.
- No use of production databases or provider quota during development.
- No production deployment, restart, secret/configuration change or merge as part of this work.


## Original Crash — Skybreak (DEMO)

The second first-party game is a one-round, server-authoritative Crash prototype. A member selects a demo stake and an auto-cashout target; the server generates the crash point using Node.js cryptographic randomness and stores the immutable result with member-scoped idempotency. The browser never supplies the crash point or payout.

- Game code: `GASTERUS_ORIGINAL_CRASH_01`
- Route: `POST /api/member/casino/original/crash/play`
- Mode: `DEMO` only; no wallet or ledger mutation.
- Multiplier values are stored as integer basis points to avoid floating-point payout arithmetic.
- Outcomes are append-only in `casino_original_crash_rounds`.
- The current multiplier curve is a prototype, capped at 10.00×. It is not a certified RTP, fairness proof, or commercial game math.
- This prototype resolves a single auto-cashout target per round; it is not a real-time manual cashout stream.

A real-money or live-streaming implementation requires a separate audited state machine, atomic stake/payout ledger integration, independent math review, responsible-play controls, operational monitoring, and explicit release approval.
