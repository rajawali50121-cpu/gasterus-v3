# GASTERUS Original Casino — Delivery Plan

## Safety boundary

The first original game is **GASTERUS Fortune**, a server-resolved 5-reel × 3-row slot with 20 paylines. The first release is strictly demo-only:
- GASTERUS_ORIGINAL_CASINO_ENABLED defaults to false.
- The endpoint requires the existing member proxy/session and CSRF protections.
- The browser sends only the demo stake and free-spin request; it never sends symbols or reel stops.
- Outcomes use Node.js crypto.randomInt on the server.
- Demo credits are not IDR, have no cash value, and never touch the member wallet, ledger, provider callbacks, or settlement.
- The initial demo has no persistent balance, persisted free-spin entitlement, or persisted game history. Demo free-spin count is held in the browser and is not suitable for money play. Do not present it as a real-money game.

## First game

- Status route: GET /api/member/casino/original/status (member session; feature flag check).
- Spin route: POST /api/member/casino/original/slot/spin
- UI: /original-slot.html
- Engine: backend/src/casino/original-slot-engine.js
- Test: backend/tests/original-slot-engine.test.js

## Second game: Archipelago Plinko

- Route: POST /api/member/casino/original/plinko/drop
- UI: /original-plinko.html
- Engine: backend/src/casino/original-plinko-engine.js
- Test: backend/tests/original-plinko-engine.test.js
- 12 server-generated left/right decisions, 13 payout buckets.
- Symmetric bucket multipliers have an exact theoretical expected return of 96.328125% for the allowed 20-credit bet increments under uniform left/right steps. This is a mathematical expectation from the binomial path distribution, not regulatory certification or production approval.
- Server uses crypto.randomInt; browser cannot choose the path.
- Demo only; no wallet, ledger, cash balance, or persisted round state.
- Stake range: 20–100,000 demo credits, in steps of 20.
- Symbols: six regular symbols, Wild, Scatter.
- Free spins: 4 scatters award 1 free spin; 5 or more award 5. Three scatters pay the scatter award but do not grant free spins. Free spins do not retrigger in this demo build.
- Paytable arithmetic uses tenths and integer demo credits; no floating-point money arithmetic.

The paytable remains preliminary. CI ran three deterministic samples of 500,000 paid spins each, including free-spin payouts: seed 20261223 = 95.2999%, seed 20261224 = 96.3835%, seed 20261225 = 95.5442%; mean = 95.7425%. Reproduce with `node backend/scripts/simulate-original-slot.js 500000 20261223` (and seeds 20261224/20261225). This is empirical simulation using a deterministic test PRNG, not exact RTP proof, regulatory certification, or approval for real-money operation. Independent paytable sign-off remains required.

## Third game: Reef Hunter Fishing

- Route: POST /api/member/casino/original/fishing/shot
- UI: /original-fishing.html
- Engine: backend/src/casino/original-fishing-engine.js
- Test: backend/tests/original-fishing-engine.test.js
- Fish tier and catch outcome are generated server-side using cryptographic randomness.
- The weighted tier probabilities, catch probabilities, and payout multipliers produce a 97% theoretical expected return under independent uniform draws. This is a mathematical model, not certification.
- Demo only; no wallet, ledger, persistent fish field, or cash value.

## Fourth game: Sky Rocket Crash

- Route: POST /api/member/casino/original/crash/round
- UI: /original-crash.html
- Engine: backend/src/casino/original-crash-engine.js
- Test: backend/tests/original-crash-engine.test.js
- One-shot auto-cashout demo. The server generates the crash point; the browser only submits stake and target.
- The discrete distribution has approximately 97% expected return for permitted fixed cashout targets under its mathematical model. This is not a real-time multiplayer game or regulatory certification.
- Demo only; no wallet, ledger, persistent round state, or cash value.

## Fifth game: Royal Baccarat

- Route: POST /api/member/casino/original/baccarat/round
- UI: /original-baccarat.html
- Engine: backend/src/casino/original-baccarat-engine.js
- Test: backend/tests/original-baccarat-engine.test.js
- Server-side Fisher-Yates shuffle using cryptographic randomInt; standard Player/Banker third-card rules.
- Demo payout rules: Player 1:1, Banker 0.95:1, Tie 8:1; Player/Banker bets push on a tie.
- Demo only; no wallet, ledger, persistent shoe, or cash value. A production shoe needs persistent round/deck state and stronger audit controls.

## Sixth game: European Roulette

- Route: POST /api/member/casino/original/roulette/spin
- UI: /original-roulette.html
- Engine: backend/src/casino/original-roulette-engine.js
- Test: backend/tests/original-roulette-engine.test.js
- European single-zero wheel, server-generated result, straight/even-money/dozen/column demo bets.
- Standard gross payouts: straight 36×, even-money 2×, dozen/column 3×. The theoretical return for standard covered bets is 36/37 (approximately 97.2973%).
- Demo only; no wallet, ledger, or cash value.

## Remaining game families

These are roadmap items, not implemented or verified by this first slice:
1. Additional arcade / instant games beyond Plinko and Fishing.
2. Additional table games beyond Baccarat and Roulette.
3. Live casino through a licensed provider integration.

Each game family needs its own rules specification, independent simulation/tests, risk limits, audit model, and UX. All real-money game flows must reuse the existing GASTERUS wallet/ledger boundary through a separately reviewed atomic integration. Do not create a second wallet.

## Release gates

1. Static syntax and unit tests pass in CI.
2. Review RNG, paytable, stake validation, free-spin flow, rate limits, authentication and CSRF.
3. Enable the feature flag only in isolated staging after approval.
4. Verify browser UX on mobile and desktop; verify error handling and disabled flag behavior.
5. Keep real-money disabled until wallet integration, regulatory/legal review, provider/certification requirements, and full end-to-end money tests are proven.
6. No production deployment or merge is authorized by this document.
