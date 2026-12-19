import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const read=async relative=>readFile(fileURLToPath(new URL(relative,import.meta.url)),"utf8");

test("provider client exposes only the retained Regular v1 odds endpoints",async()=>{
  const client=await read("../src/sportsbook-next/sportradar-client.js");
  assert.match(client,/getRegularSportEventMarkets/);
  assert.match(client,/getRegularDailySchedule/);
  assert.doesNotMatch(client,/oddscomparison-prematch|prematchBaseUrl|getAllDailySportEventMarkets|getSportEventMarkets\(/i);
  assert.doesNotMatch(client,/getSports\(|getBooks\(|getCompetitions\(/);
});
test("worker supervisor and image contain no retired odds worker",async()=>{
  const supervisor=await read("../src/sportsbook-next/worker-supervisor.js");
  const image=await read("../../deploy/Dockerfile.sportsbook-v2-worker");
  assert.match(supervisor,/regular-v1-worker\.js/);
  assert.match(supervisor,/soccer-v4-worker\.js/);
  assert.match(supervisor,/internal-model-worker\.js/);
  assert.match(supervisor,/settlement-worker\.js/);
  assert.doesNotMatch(supervisor,/odds-comparison-prematch-v2|sportsbook-next\/worker\.js/);
  assert.doesNotMatch(image,/SPORTRADAR_ODDS_ENABLED|sportsbook-next\/worker\.js/);
});
test("in-house pricing owns FT and HT markets without provider baseline dependency",async()=>{
  const worker=await read("../src/sportsbook-next/internal-model-worker.js");
  const marketService=await read("../src/sportsbook-next/internal-market-service.js");
  assert.match(worker,/calculateSoccerFairMarkets/);
  assert.match(worker,/pricingSource:"gasterus-elo-poisson-internal"/);
  assert.match(worker,/providerBaselineRequired:false/);
  assert.doesNotMatch(worker,/loadOddsComparisonBaseline|ODDS_COMPARISON_PREMATCH_V2|oddscomparison-prematch/i);
  assert.doesNotMatch(marketService,/ODDS_COMPARISON_PREMATCH_V2/);
});
