import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  evaluateSoccerMarketLeg, calculateTicketPayout
} from "../src/sportsbook-next/settlement-rules.js";

const read = async relative => readFile(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("member feed, eligibility and ticket placement use only GASTERUS-owned markets", async () => {
  const app = await read("../src/app.js");
  const service = await read("../src/sportsbook-next/internal-market-service.js");
  assert.match(app, /readInternalSportsbookSnapshot/);
  assert.match(app, /createInternalSportsbookTicket\(member/);
  assert.match(app, /createInternalSportsbookMarket/);
  assert.match(app, /sportsbook-v2-public-feed/);
  assert.match(service, /JOIN sportsbook_internal_markets/);
  assert.match(service, /JOIN sportsbook_internal_selections/);
  assert.match(service, /marketCode: row\.market_code/);
  assert.match(service, /id: row\.market_code/);
  assert.match(service, /FOR UPDATE OF m,s/);
  assert.match(service, /SPORTSBOOK_PRICE_CHANGED/);
  assert.match(service, /getInternalSportsbookReadiness\(\{redis,env\}\)/);
  assert.match(service, /must not extend the owner's original odds expiry/);
  assert.match(service, /Serialize incident suspension against ticket acceptance/);
  assert.match(service, /SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=\$1 FOR UPDATE/);
  assert.match(service, /gasterus-internal/);
  const settlement = await read("../src/sportsbook-next/settlement-service.js");
  assert.match(settlement, /releaseInternalTicketExposure/);
  assert.match(settlement, /reason:"SETTLEMENT"/);
  assert.match(settlement, /reason:"MANUAL_VOID"/);
  assert.match(settlement, /sportsbook_internal_exposure_movements/);
  assert.doesNotMatch(service, /SportradarClient|revalidateBetPriceWithProvider|oddscomparison/);
});

test("internal odds are derived from fresh Odds Comparison baselines before in-house margin and liability pricing", async () => {
  const worker = await read("../src/sportsbook-next/internal-model-worker.js");
  const baseline = await read("../src/sportsbook-next/baseline-pricing.js");
  const marketService = await read("../src/sportsbook-next/internal-market-service.js");
  assert.match(worker, /loadOddsComparisonBaseline/);
  assert.match(worker, /blendBaselineProbabilities/);
  assert.match(worker, /for\(const baseline of baselines\)/);
  assert.match(worker, /SPORTSBOOK_MODEL_BLEND_BPS/);
  assert.match(baseline, /sr:market:1/);
  assert.match(baseline, /sr:market:16/);
  assert.match(baseline, /sr:market:18/);
  assert.match(baseline, /regular-v1:/);
  assert.match(marketService, /balanceMarketLiability/);
  assert.match(marketService, /priceMarket/);
  assert.match(marketService, /normalizePricingEvidence/);
  assert.match(marketService, /pricingEvidence/);
  assert.match(marketService, /validUntil/);
  assert.match(marketService, /effectiveExpiryAt=Math\.min\(requestedExpiryAt,sourceExpiryAt\)/);
  assert.match(worker, /Date\.parse\(baseline\.validUntil\) <= Date\.now\(\)\+30_000/);
});

test("owner market desk is reachable through protected owner routes", async () => {
  const app = await read("../src/app.js");
  const desk = await read("../../admin/public/sportsbook-markets.html");
  const consolePage = await read("../../admin/public/console.html");
  assert.match(app, /sportsbook.*v2.*fixtures/);
  assert.match(app, /sportsbook.*v2.*internal-markets/);
  assert.match(app, /ownerSession\(req,'markets:write'\)/);
  assert.match(app, /requireCsrf\(req,owner\)/);
  assert.match(desk, /internal-markets/);
  assert.match(desk, /fairProbability/);
  assert.match(desk, /marginBps/);
  assert.match(consolePage, /sportsbook-markets\.html/);
});

test("Sportradar odds feeds are wired into the existing supervisor behind explicit default-off flags", async () => {
  const supervisor = await read("../src/sportsbook-next/worker-supervisor.js");
  assert.match(supervisor, /odds-comparison-prematch-v2/);
  assert.match(supervisor, /worker\.js/);
  assert.match(supervisor, /isSportradarOddsEnabled\(\)/);
  assert.match(supervisor, /odds-comparison-regular-v1/);
  assert.match(supervisor, /regular-v1-worker\.js/);
  assert.match(supervisor, /SPORTRADAR_REGULAR_ENABLED/);
  assert.match(supervisor, /soccer-v4-results/);
  assert.match(supervisor, /soccer-v4-fixtures-timeline/);
  assert.match(supervisor, /sportsbook-settlement/);
  assert.match(supervisor, /internal-model-worker\.js/);
  const workerImage = await read("../../deploy/Dockerfile.sportsbook-v2-worker");
  assert.match(workerImage, /SPORTRADAR_ODDS_ENABLED=false/);
  assert.match(workerImage, /SPORTRADAR_REGULAR_ENABLED=false/);
  assert.match(workerImage, /node --check backend\/src\/sportsbook-next\/worker\.js/);
  assert.match(workerImage, /node --check backend\/src\/sportsbook-next\/regular-v1-worker\.js/);
});

test("internal ticket migration is additive and records ownership identity on each leg", async () => {
  const migration = await read("../migrations/064_sportsbook_internal_betting_integration.sql");
  assert.match(migration, /ADD COLUMN IF NOT EXISTS internal_market_id/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS internal_selection_id/);
  assert.match(migration, /pricing_source/);
  assert.match(migration, /sportsbook_v2_ticket_legs_internal_identity_ck/);
  assert.match(migration, /REFERENCES sportsbook_internal_markets/);
  const exposureMigration = await read("../migrations/067_sportsbook_internal_exposure_release.sql");
  assert.match(exposureMigration, /ticket_leg_id UUID NOT NULL UNIQUE/);
  assert.match(exposureMigration, /liability_released BIGINT/);
});

test("frontend betslip sends internal market and selection identifiers, never provider book identifiers", async () => {
  const script = await read("../../frontend/js/sportsbook-v2.js");
  const page = await read("../../frontend/sportsbook.html");
  assert.match(script, /internalMarketId/);
  assert.match(script, /internalSelectionId/);
  assert.match(script, /providerEventId:sportEventId,internalMarketId,internalSelectionId,expectedOdds/);
  assert.doesNotMatch(script, /providerBookId,providerSelectionKey,expectedOdds\}\)\=\>/);
  assert.match(page, /Odds dan betting internal GASTERUS/);
  assert.match(page, /sportsbook-v2\.js\?v=20261216-internal-engine-2/);
});

test("internal Elo/Poisson model produces normalized 1X2, totals and Asian Handicap prices", async () => {
  const model = await import("../src/sportsbook-next/internal-soccer-model.js");
  const balanced = model.calculateSoccerFairMarkets({
    homeRating:1500,awayRating:1500,
    homeMatches:0,awayMatches:0
  });
  assert.equal(balanced.markets.length,88);
  assert.ok(balanced.markets.some(item=>item.marketCode==="SOCCER_1X2_3WAY"&&item.periodCode==="HT"));
  assert.ok(balanced.markets.some(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.periodCode==="HT"));
  assert.ok(balanced.markets.some(item=>item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&item.periodCode==="HT"));
  const oneXTwo = balanced.markets.find(item=>item.marketCode==="SOCCER_1X2_3WAY"&&item.periodCode==="FT");
  assert.ok(Math.abs(oneXTwo.selections.reduce((sum,item)=>sum+item.fairProbability,0)-1)<1e-7);
  const totals = balanced.markets.find(item=>item.marketCode==="SOCCER_TOTALS_2WAY"&&item.periodCode==="FT"&&item.lineValue===2.5);
  assert.ok(Math.abs(totals.selections.reduce((sum,item)=>sum+item.fairProbability,0)-1)<1e-7);
  const handicap = balanced.markets.find(item=>item.marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"&&item.periodCode==="FT"&&item.lineValue===-0.5);
  assert.ok(Math.abs(handicap.selections.reduce((sum,item)=>sum+item.fairProbability,0)-1)<1e-7);
  assert.ok(balanced.markets.some(item=>item.periodCode==="FT"));
  assert.ok(balanced.markets.some(item=>item.periodCode==="HT"));
  const strongerHome = model.calculateSoccerFairMarkets({homeRating:1700,awayRating:1300,homeMatches:10,awayMatches:10});
  const strongerHome1x2 = strongerHome.markets.find(item=>item.marketCode==="SOCCER_1X2_3WAY"&&item.periodCode==="FT");
  assert.ok(strongerHome1x2.selections.find(item=>item.selectionCode==="HOME").fairProbability >
    oneXTwo.selections.find(item=>item.selectionCode==="HOME").fairProbability);
  const elo = model.updateEloRatings({
    homeRating:1500,awayRating:1500,homeScore:0,awayScore:2
  });
  assert.ok(elo.homeRating<1500);
  assert.ok(elo.awayRating>1500);
});

test("Asian Handicap quarter line supports half-win and half-loss calculations", () => {
  const homePlusQuarter = evaluateSoccerMarketLeg({
    marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
    settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY",
    outcomeCode: "HOME_HANDICAP", lineValue: "0.25",
    result: { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true }
  });
  const homeMinusQuarter = evaluateSoccerMarketLeg({
    marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
    settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY",
    outcomeCode: "HOME_HANDICAP", lineValue: "-0.25",
    result: { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true }
  });
  assert.equal(homePlusQuarter, "HALF_WON");
  assert.equal(homeMinusQuarter, "HALF_LOST");
});

test("Asian totals quarter line and parlay half outcomes preserve exact payout arithmetic", () => {
  const over = evaluateSoccerMarketLeg({
    marketCode: "SOCCER_TOTALS_2WAY",
    settlementRule: "SOCCER_TOTALS_2WAY",
    outcomeCode: "OVER", lineValue: "2.25",
    result: { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true }
  });
  const under = evaluateSoccerMarketLeg({
    marketCode: "SOCCER_TOTALS_2WAY",
    settlementRule: "SOCCER_TOTALS_2WAY",
    outcomeCode: "UNDER", lineValue: "2.25",
    result: { status: "closed", homeScore: 1, awayScore: 1, isFinal: true, verified: true }
  });
  assert.equal(over, "HALF_LOST");
  assert.equal(under, "HALF_WON");
  assert.equal(calculateTicketPayout(100, [{ resultStatus: "HALF_WON", acceptedOdds: "2.00" }]), 150);
  assert.equal(calculateTicketPayout(100, [{ resultStatus: "HALF_LOST", acceptedOdds: "2.00" }]), 50);
});

test("GASTERUS odds pricing accepts explicit three-way and two-way probabilities", async () => {
  const module = await import("../src/sportsbook-next/internal-odds-engine.js");
  const oneXTwo = module.priceMarket({
    marketType: "SOCCER_1X2_3WAY",
    marginBps: 500,
    selections: [
      { key: "HOME", fairProbability: 0.5 },
      { key: "DRAW", fairProbability: 0.25 },
      { key: "AWAY", fairProbability: 0.25 }
    ]
  });
  assert.equal(oneXTwo.length, 3);
  assert.ok(oneXTwo.every(price => Number(price.oddsDecimal) > 1));
});

test("internal model skips only finite AH/OU lines rejected by the explicit odds ceiling", async () => {
  const worker = await read("../src/sportsbook-next/internal-model-worker.js");
  assert.match(worker, /error\?\.code==="INTERNAL_ODDS_OUT_OF_RANGE"/);
  assert.match(worker, /SOCCER_ASIAN_HANDICAP_2WAY.*SOCCER_TOTALS_2WAY/);
  assert.match(worker, /Number\.isFinite\(baseline\.lineValue\)/);
  assert.match(worker, /unpriceable\+\+/);
  assert.match(worker, /maxDecimalOdds:1000/);
  assert.match(worker, /healthy:published\.failed===0/);
  assert.match(worker, /unpriceable,failed/);
  assert.match(worker, /failed\+\+/);
});


test("public live scoreboard exposes last-known Soccer v4 score and timeline without enabling live betting", async () => {
  const app = await read("../src/app.js");
  const frontend = await read("../../frontend/js/sportsbook-v2.js");
  assert.match(app, /sportsbook.*v2.*live/);
  assert.match(app, /sportsbook_soccer_v4_timeline_events/);
  assert.match(app, /bettable:false/);
  assert.match(app, /sourceAgeSeconds===null\|\|sourceAgeSeconds>10_800/);
  assert.match(frontend, /fetchLiveSportsbookSnapshot/);
  assert.match(frontend, /api\/public\/sportsbook\/v2\/live/);
  assert.match(frontend, /event\.liveScore/);
  assert.match(frontend, /event\.timeline/);
  assert.match(frontend, /SKOR TERAKHIR/);
});
