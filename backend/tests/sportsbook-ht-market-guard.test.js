import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("uncalibrated HT AH and totals are hidden from snapshots and fixture coverage",async()=>{
  const source=await readFile(new URL("../src/sportsbook-next/internal-market-service.js",import.meta.url),"utf8");
  const snapshot=source.slice(
    source.indexOf("export async function readInternalSportsbookSnapshot"),
    source.indexOf("export async function listInternalSportsbookFixtures")
  );
  const fixtures=source.slice(
    source.indexOf("export async function listInternalSportsbookFixtures"),
    source.indexOf("function heartbeatHealthy")
  );
  const blocked="m.period_code='HT' AND m.market_code IN ('SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')";
  assert.ok(snapshot.includes(blocked),"member snapshot must exclude HT AH/O-U");
  assert.ok(fixtures.includes(blocked),"fixture market count must exclude HT AH/O-U");
});

test("uncalibrated HT AH and totals cannot be created or accepted",async()=>{
  const source=await readFile(new URL("../src/sportsbook-next/internal-market-service.js",import.meta.url),"utf8");
  const validation=source.slice(
    source.indexOf("function validateMarketInput"),
    source.indexOf("export async function createInternalSportsbookMarket")
  );
  const acceptance=source.slice(source.indexOf("export async function createInternalSportsbookTicket"));
  assert.match(validation,/periodCode!==\\"HT\\"\|\|marketCode===\\"SOCCER_1X2_3WAY\\"/);
  assert.match(acceptance,/row\.period_code!==\\"HT\\"\|\|row\.market_code===\\"SOCCER_1X2_3WAY\\"/);
  assert.match(acceptance,/INTERNAL_HT_MARKET_NOT_CALIBRATED/);
});
