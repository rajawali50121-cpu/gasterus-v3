import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  evaluateSoccerMarketLeg, calculateTicketPayout
} from "../src/sportsbook-next/settlement-rules.js";
import {
  normalizeRiskReserveBalance, isCurrentInternalMarketForMovementGuard,
  validateMarketPublication
} from "../src/sportsbook-next/internal-market-service.js";

const read = async relative => readFile(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("OWNER O/U and Asian Handicap cannot bypass skill publication evidence", () => {
  const base={providerEventId:"sr:sport_event:12345",periodCode:"FT",oddsOrigin:"OWNER"};
  const ou=validateMarketPublication({...base,marketCode:"SOCCER_TOTALS_2WAY",lineValue:2.5},null,{publicationEnabled:true});
  const ah=validateMarketPublication({...base,marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:-0.25},null,{publicationEnabled:true});
  assert.equal(ou.allowed,false);
  assert.equal(ou.reason,"INTERNAL_MODEL_CALIBRATION_UNAVAILABLE");
  assert.equal(ah.allowed,false);
  assert.equal(ah.reason,"AH_INDEPENDENT_LINE_PRICE_EVIDENCE_UNAVAILABLE");
  assert.equal(validateMarketPublication({...base,marketCode:"SOCCER_1X2_3WAY",lineValue:null},null,{publicationEnabled:false}).allowed,true);
});


test("odds movement guard only applies to an active, unexpired market", () => {
  const now = Date.parse("2026-12-23T12:00:00.000Z");
  assert.equal(isCurrentInternalMarketForMovementGuard({
    status:"ACTIVE",odds_expires_at:new Date(now+120_000).toISOString()
  },now),true);
  assert.equal(isCurrentInternalMarketForMovementGuard({
    status:"SUSPENDED",odds_expires_at:new Date(now+120_000).toISOString()
  },now),false);
  assert.equal(isCurrentInternalMarketForMovementGuard({
    status:"ACTIVE",odds_expires_at:new Date(now-1).toISOString()
  },now),false);
  assert.equal(isCurrentInternalMarketForMovementGuard({
    status:"ACTIVE",odds_expires_at:"invalid"
  },now),false);
});

test("risk reserve balance is read exactly and rejected when outside the safe integer contract", () => {
  assert.equal(normalizeRiskReserveBalance("150000000"), 150000000);
  assert.equal(normalizeRiskReserveBalance(150000000), 150000000);
  assert.equal(normalizeRiskReserveBalance(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  assert.equal(normalizeRiskReserveBalance(String(BigInt(Number.MAX_SAFE_INTEGER) + 1n)), null);
  assert.equal(normalizeRiskReserveBalance("150000000.5"), null);
  assert.equal(normalizeRiskReserveBalance(null), null);
});

test("member feed, eligibility and ticket placement use only GASTERUS-owned markets", async () => {
  const app = await read("../src/app.js");
  const service = await read("../src/sportsbook-next/internal-market-service.js");
  const oddsEngine = await read("../src/sportsbook-next/internal-odds-engine.js");
  assert.match(app, /readInternalSportsbookSnapshot/);
  assert.match(app, /createInternalSportsbookTicket\(member/);
  assert.match(app, /createInternalSportsbookMarket/);
  assert.match(app, /sportsbook-v2-public-feed/);
  assert.match(service, /LEFT JOIN sportsbook_internal_markets/);
  assert.match(service, /LEFT JOIN sportsbook_internal_selections/);
  assert.match(service, /fixtureFresh/);
  assert.match(service, /oddsStatus/);
  assert.match(service, /fixtureSeedRows/);
  assert.match(service, /marketCode: row\.market_code/);
  assert.match(service, /id: row\.market_code/);
  assert.match(service, /FOR UPDATE OF m,s/);
  assert.match(service, /SPORTSBOOK_PRICE_CHANGED/);
  assert.match(service, /FOR UPDATE OF e,s/);
  assert.match(service, /SPORTSBOOK_RISK_LIMITS_NOT_CONFIGURED/);
  assert.match(oddsEngine, /SPORTSBOOK_MAX_MEMBER_EXPOSURE_EXCEEDED/);
  assert.match(oddsEngine, /SPORTSBOOK_MAX_MARKET_LIABILITY_EXCEEDED/);
  assert.match(oddsEngine, /SPORTSBOOK_MAX_EVENT_LIABILITY_EXCEEDED/);
  assert.match(service, /SPORTSBOOK_EVENT_LIABILITY_UNAVAILABLE/);
  assert.match(service, /function assertFreshFixtureForPricing/);
  assert.match(service, /return 900;/);
  assert.doesNotMatch(service, /SPORTSBOOK_INTERNAL_FIXTURE_MAX_AGE_SECONDS/);
  const publicSnapshot=service.slice(service.indexOf("export async function readInternalSportsbookSnapshot"));
  const fixtureList=service.slice(service.indexOf("export async function listInternalSportsbookFixtures"));
  assert.match(publicSnapshot,/e\.provider_generated_at IS NOT NULL/);
  assert.match(publicSnapshot,/e\.snapshot_at IS NOT NULL/);
  const marketJoin=publicSnapshot.slice(
    publicSnapshot.indexOf("LEFT JOIN sportsbook_internal_markets"),
    publicSnapshot.indexOf("LEFT JOIN sportsbook_internal_selections")
  );
  assert.match(marketJoin,/AND e\.snapshot_at IS NOT NULL/);
  assert.match(marketJoin,/AND e\.provider_generated_at IS NOT NULL/);
  const fixtureWhereStart=publicSnapshot.indexOf("WHERE e.sport_id");
  const fixtureOrderStart=publicSnapshot.indexOf("ORDER BY e.scheduled_at",fixtureWhereStart);
  assert.ok(fixtureWhereStart>=0&&fixtureOrderStart>fixtureWhereStart,
    "public fixture query must retain a bounded fixture WHERE clause");
  const fixtureWhere=publicSnapshot.slice(fixtureWhereStart,fixtureOrderStart);
  assert.doesNotMatch(fixtureWhere,/e\.snapshot_at IS NOT NULL/);
  assert.doesNotMatch(fixtureWhere,/e\.provider_generated_at IS NOT NULL/);
  assert.doesNotMatch(fixtureList,/WHERE[\s\S]*?e\.snapshot_at IS NOT NULL/);
  assert.match(service, /snapshot_at,provider_generated_at/);
  assert.ok((service.match(/assertFreshFixtureForPricing\(/g)||[]).length>=3,
    "fixture freshness must be checked at market creation and ticket acceptance");
  assert.match(oddsEngine, /INTERNAL_FIXTURE_STALE/);
  assert.match(service, /lockedEventIds=\[\.\.\.new Set\(legs\.map\(leg=>leg\.providerEventId\)\)\]\.sort\(\)/);
  assert.match(service, /MAX\(COALESCE\(exposure\.gross_liability,0\)::bigint\)/);
  assert.match(service, /assertSportsbookEventLiability/);
  const ticketAcceptance = service.slice(service.indexOf("export async function createInternalSportsbookTicket"));
  const riskGuardPosition = ticketAcceptance.indexOf("assertSportsbookRiskExposure");
  const ticketInsertPosition = ticketAcceptance.indexOf("INSERT INTO sportsbook_v2_tickets");
  const ledgerDebitPosition = ticketAcceptance.indexOf("postTransfer(client");
  assert.ok(riskGuardPosition > 0 && riskGuardPosition < ticketInsertPosition && riskGuardPosition < ledgerDebitPosition,
    "aggregate risk guards must run before ticket insertion and ledger debit");
  assert.match(service, /getInternalSportsbookReadiness\(\{redis,env\}\)/);
  assert.match(service, /createAuthoritativeQuotaLedger\(\{ pool: quotaLedgerPool \}\)/);
  assert.match(service, /loadSoccerQuotaUsage = async config/);
  assert.match(service, /SOCCER_RESULTS_QUOTA_UNAVAILABLE/);
  assert.doesNotMatch(service, /getSoccerV4QuotaUsage\(redis, soccerConfig/);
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

test("FT and HT prices are generated by the in-house Elo/Poisson model", async () => {
  const worker = await read("../src/sportsbook-next/internal-model-worker.js");
  const marketService = await read("../src/sportsbook-next/internal-market-service.js");
  assert.match(worker, /calculateSoccerFairMarkets/);
  assert.match(worker, /pricingSource:"gasterus-elo-poisson-internal"/);
  assert.match(worker, /providerBaselineRequired:false/);
  assert.doesNotMatch(worker, /loadOddsComparisonBaseline|ODDS_COMPARISON_PREMATCH_V2|oddscomparison-prematch/i);
  assert.match(marketService, /priceMarket/);
  assert.match(marketService, /balanceMarketLiability/);
});

test("Supabase session-pooler connection budget is bounded across worker processes", async () => {
  const config = await read("../src/config.js");
  const budget = await read("../src/postgres-pool-budget.js");
  const workerDb = await read("../src/sportsbook-next/db.js");
  assert.match(config, /pgPoolMax: resolvePgPoolMax\(process\.env\.PG_POOL_MAX\)/);
  assert.match(budget, /HARD_MAX_PG_POOL_SIZE = 1/);
  assert.match(workerDb, /max: 1/);
  assert.match(workerDb, /max: 1,\s*application_name: "gasterus-sportradar-quota-ledger"/);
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
  assert.ok(app.includes("COUNT(*) FILTER(WHERE status='ACTIVE')::int AS active_markets"));
  assert.match(app, /WHERE status='ACTIVE' OR max_liability>0/);
  assert.match(desk, /Monitoring tidak tersedia/);
  assert.match(desk, /Data tiket tidak tersedia/);
  assert.match(consolePage, /sportsbook-markets\.html/);
});

test("worker supervisor contains only retained feed and in-house workers", async () => {
  const supervisor = await read("../src/sportsbook-next/worker-supervisor.js");
  assert.doesNotMatch(supervisor, /odds-comparison-prematch-v2|backend\/src\/sportsbook-next\/worker\.js/);
  assert.match(supervisor, /odds-comparison-regular-v1/);
  assert.match(supervisor, /regular-v1-worker\.js/);
  assert.match(supervisor, /SPORTRADAR_REGULAR_ENABLED/);
  assert.match(supervisor, /soccer-v4-results/);
  assert.match(supervisor, /soccer-v4-fixtures-timeline/);
  assert.match(supervisor, /sportsbook-settlement/);
  assert.match(supervisor, /internal-model-worker\.js/);
  const workerImage = await read("../../deploy/Dockerfile.sportsbook-v2-worker");
  assert.doesNotMatch(workerImage, /SPORTRADAR_ODDS_ENABLED|backend\/src\/sportsbook-next\/worker\.js/);
  assert.match(workerImage, /SPORTRADAR_REGULAR_ENABLED=false/);
  assert.match(workerImage, /regular-v1-worker\.js/);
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
  assert.match(script, /ODDS BELUM TERSEDIA/);
  assert.match(script, /DATA PERTANDINGAN TERTUNDA/);
  assert.match(script, /fixtureOnly/);
  assert.match(page, /sportsbook-v2\.js\?v=20261228-fixture-fallback-1/);
  assert.match(page, /sportsbook-v2\.css\?v=20261228-fixture-fallback-1/);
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
  assert.match(worker, /Number\.isFinite\(market\.lineValue\)/);
  assert.match(worker, /unpriceable\+\+/);
  assert.match(worker, /maxDecimalOdds:1000/);
  assert.match(worker, /healthy:published\.failed===0/);
  assert.match(worker, /unpriceable,failed/);
  assert.match(worker, /failed\+\+/);
});


test("public live scoreboard exposes last-known Soccer v4 score and timeline without enabling live betting", async () => {
  const app = await read("../src/app.js");
  const liveSnapshot = await read("../src/sportsbook-next/live-snapshot-service.js");
  const frontend = await read("../../frontend/js/sportsbook-v2.js");
  assert.match(app, /sportsbook.*v2.*live/);
  assert.match(liveSnapshot, /sportsbook_soccer_v4_timeline_events/);
  assert.match(liveSnapshot, /bettable:\s*false/);
  assert.match(liveSnapshot, /sourceAgeSeconds\s*===\s*null\s*\|\|\s*sourceAgeSeconds\s*>\s*10_800/);
  assert.match(frontend, /fetchLiveSportsbookSnapshot/);
  assert.match(frontend, /SPORTSBOOK_API_BASE/);
  assert.match(frontend, /public\/sportsbook\/v2\/live/);
  assert.match(frontend, /event\.liveScore/);
  assert.match(frontend, /event\.timeline/);
  assert.match(frontend, /SKOR TERAKHIR/);
});


test("internal model generates candidates but publishes only with measured internal FT calibration", async () => {
  const worker = await read("../src/sportsbook-next/internal-model-worker.js");
  assert.ok(worker.includes("const FIXTURE_BATCH_CURSOR_KEY="));
  assert.match(worker,/const INTERNAL_MODEL_COMPETITION_ID="sr:competition:17"/);
  assert.match(worker,/AND e\.competition_id=\$2/);
  assert.match(worker,/WHERE processed_event\.competition_id=\$3/);
  assert.doesNotMatch(worker,/homeCrossCompetitionHistory\|\|ratings\.awayCrossCompetitionHistory/);
  assert.match(worker,/Elo ratings are rebuilt from verified EPL results only/);
  assert.match(worker,/provider_payload->'sport_event'->>'start_time_confirmed'/);
  const marketService = await read("../src/sportsbook-next/internal-market-service.js");
  assert.match(marketService,/provider_payload->'sport_event'->>'start_time_confirmed'/);
  assert.match(marketService,/provider_payload->'sport_event'->>'replaced_by'/);
  assert.ok(worker.includes("selectFixtureBatchPage(eligibleResult.rows,{limit,batchSequence})"));
  assert.ok(worker.includes("const eligibleFixtureCount=Number(eligibleResult.rowCount||0)"));
  assert.ok(!worker.includes("OFFSET (($3::bigint * $1::bigint)"));
  assert.ok(worker.includes("const mainMarkets=selectMainSoccerMarkets(model.markets,[])"));
  assert.ok(worker.includes("for(const market of mainMarkets)"));
  assert.ok(worker.includes('pricingSource:"gasterus-elo-poisson-internal"'));
  assert.ok(worker.includes('regularV1Role:"benchmark-only"'));
  assert.ok(worker.includes("const calibrationReport=await loadInternalCalibrationReport()"));
  assert.ok(worker.includes("buildWalkForwardSoccerBacktest(source.rows)"));
  assert.ok(worker.includes("buildInternalModelCalibrationEvidence"));
  assert.ok(worker.includes("internalCalibrationEvidence:pricingEvidence"));
  assert.ok(worker.includes("calibrationNotReady"));
  assert.ok(worker.includes("calibrationValidated"));
  assert.ok(worker.includes("strictOosOneXTwoSamples"));
  assert.ok(worker.includes("strictOosOverUnder25Samples"));
  assert.ok(worker.includes("providerBaselineRequired:false"));
  assert.doesNotMatch(worker,/loadRegularV1Baseline|baselineByEvent|providerBaselineEvidence|BASELINE_MISSING|activate_observed_regular_v1_ft_mappings|verifiedMappingKeys|mappingMissing/);
  assert.doesNotMatch(marketService,/ODDS_COMPARISON_REGULAR_V1|providerBaselineEvidence/);
  assert.match(worker,/logMarketBaselineDecision/);
  assert.match(worker,/Internal model market baseline decision/);
  assert.ok(worker.includes("pricingEvidence:market.pricingEvidence"));
  assert.ok(worker.includes("if(!publicationGate.allowed){"));
  assert.ok(worker.includes("limit=100,marginBps=500,expirySeconds=900,lookaheadHours=12"));
  assert.ok(worker.includes("($1::int * interval '1 hour')"));
  const { selectFixtureBatchPage } = await import("../src/sportsbook-next/internal-model-fixture-batch.js");
  const fixtureRows = Array.from({length:33},(_,index)=>({id:"event-"+index}));
  assert.deepEqual(selectFixtureBatchPage(fixtureRows,{limit:100,batchSequence:9}),fixtureRows);
  assert.deepEqual([
    ...selectFixtureBatchPage(fixtureRows,{limit:16,batchSequence:1}),
    ...selectFixtureBatchPage(fixtureRows,{limit:16,batchSequence:2}),
    ...selectFixtureBatchPage(fixtureRows,{limit:16,batchSequence:3})
  ],fixtureRows);
  assert.ok(worker.includes('SPORTSBOOK_INTERNAL_MODEL_POLL_SECONDS",60,30,900'));
  assert.ok(worker.includes('SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900'));
  assert.ok(worker.includes('SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",100,1,100'));
  assert.ok(worker.includes('SPORTSBOOK_INTERNAL_MODEL_LOOKAHEAD_HOURS",12,1,72'));
  assert.ok(worker.includes("const fixtureMaxAgeSeconds=900;"));
  assert.ok(worker.includes("e.snapshot_at IS NOT NULL"));
  assert.ok(worker.includes("e.snapshot_at > now()-($2::int * interval '1 second')"));
  assert.ok(worker.includes("e.provider_generated_at IS NOT NULL"));
  assert.ok(worker.includes("e.provider_generated_at > now()-($2::int * interval '1 second')"));
  assert.ok(worker.includes("fixtureBatchTruncated"));
  assert.ok(worker.includes("shouldPublishInternalSoccerMarket"));
  assert.ok(worker.includes("suspendStaleModelMarkets"));
  const cleanup = await read("../src/sportsbook-next/market-cleanup.js");
  assert.match(cleanup,/status='SUSPENDED'/);
  assert.match(cleanup,/status='CLOSED'/);
  const model = await import("../src/sportsbook-next/internal-soccer-model.js");
  const markets = model.selectMainSoccerMarkets(model.calculateSoccerFairMarkets({}).markets);
  assert.equal(markets.length, 6);
  assert.deepEqual(new Set(markets.map(m => m.periodCode)), new Set(["FT","HT"]));
  for (const period of ["FT","HT"]) {
    assert.ok(markets.some(m => m.periodCode === period && m.marketCode === "SOCCER_1X2_3WAY"));
    assert.ok(markets.some(m => m.periodCode === period && m.marketCode === "SOCCER_TOTALS_2WAY"));
    assert.ok(markets.some(m => m.periodCode === period && m.marketCode === "SOCCER_ASIAN_HANDICAP_2WAY"));
  }
  assert.equal(markets.filter(m => model.shouldPublishInternalSoccerMarket({
    periodCode:m.periodCode,marketCode:m.marketCode,homeMatches:0,awayMatches:0
  })).length,0);
  assert.equal(model.shouldPublishInternalSoccerMarket({
    periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",homeMatches:20,awayMatches:20
  }),false);
  assert.equal(model.shouldPublishInternalSoccerMarket({
    periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",homeMatches:3,awayMatches:3
  }),true);
  assert.equal(model.shouldPublishInternalSoccerMarket({
    periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",homeMatches:2,awayMatches:10
  }),false);
});

test("OWNER sportsbook monitoring exposes ticket and exact liability summaries", async () => {
  const app = await read("../src/app.js");
  const admin = await read("../../admin/public/sportsbook-markets.html");
  assert.match(app, /sportsbook.*v2.*monitoring/);
  assert.match(app, /ownerSession\(req,'bets:read'\)/);
  assert.match(app, /sportsbook_internal_exposure/);
  assert.match(app, /sportsbook_v2_tickets/);
  assert.match(admin, /monitorSummary/);
  assert.match(admin, /ticketRows/);
  assert.match(admin, /BigInt\(value\|\|0\)/);
});

test("internal model does not publish from partially replayed or invalid verified-result batches", async () => {
  const worker = await read("../src/sportsbook-next/internal-model-worker.js");
  assert.match(worker, /ORDER BY e\.scheduled_at ASC,e\.provider_event_id ASC/);
  assert.match(worker, /if\(resultSync\.candidates>=resultsBatchLimit\|\|resultSync\.skipped>0\)/);
  assert.match(worker, /verified result backlog or invalid model input/);
  assert.match(worker, /if\(!Number\.isSafeInteger\(homeScore\)\|\|!Number\.isSafeInteger\(awayScore\)\|\|homeScore<0\|\|awayScore<0\)\{skipped\+\+;return false;\}/);
});


test("market publication flag is enforced at model service, public API, and WebSocket snapshot boundaries", async () => {
  const service = await read("../src/sportsbook-next/internal-market-service.js");
  const app = await read("../src/app.js");
  const websocket = await read("../src/sportsbook-next/ws-gateway.js");
  const modelWorker = await read("../src/sportsbook-next/internal-model-worker.js");

  assert.match(service, /SPORTSBOOK_MARKET_PUBLICATION_ENABLED/);
  assert.match(service, /evaluateMarketPublicationGate/);
  assert.match(service, /publicOnly = false/);
  const publicSnapshotQuery=service.slice(
    service.indexOf("export async function readInternalSportsbookSnapshot"),
    service.indexOf("export async function listInternalSportsbookFixtures")
  );
  assert.match(publicSnapshotQuery,/PUBLIC_SPORTSBOOK_COMPETITION_ID/);
  assert.match(publicSnapshotQuery,/AND e\.competition_id=\$2/);
  assert.match(service, /validateMarketPublication\(/);
  assert.match(service, /marketCode===\"SOCCER_1X2_3WAY\"&&oddsOrigin===\"OWNER\"/);
  assert.doesNotMatch(service, /if\(row\.market_odds_origin!==\"MODEL\"\)return true;/);
  assert.match(service, /validateMarketPublication\([\s\S]*?row\.pricing_evidence/);
  assert.match(service, /validateMarketPublication\([\s\S]*?oddsOrigin/);
  assert.match(service, /const expectedMarket=\{/);
  assert.match(service, /evaluateMarketPublicationGate\(\{/);
  assert.match(service, /\}\)\.allowed;/);
  assert.match(service, /reasons\.push\("MARKET_PUBLICATION_DISABLED"\)/);
  assert.match(app, /readInternalSportsbookSnapshot\(\{publicOnly:true\}\)/);
  assert.match(websocket, /readInternalSportsbookSnapshot\(\{publicOnly:true\}\)/);
  assert.match(modelWorker, /SPORTSBOOK_MARKET_PUBLICATION_ENABLED==="true"/);
});

test("public internal-market snapshot derives live state from the fixture, not an absent internal-market column", async () => {
  const service = await read("../src/sportsbook-next/internal-market-service.js");
  const snapshot = service.slice(
    service.indexOf("export async function readInternalSportsbookSnapshot"),
    service.indexOf("export async function listInternalSportsbookFixtures")
  );
  assert.match(snapshot, /COALESCE\(\(e\.provider_payload->>'isInPlay'\)::boolean,FALSE\) AS market_is_live/);
  assert.doesNotMatch(snapshot, /m\.is_live/);
});
