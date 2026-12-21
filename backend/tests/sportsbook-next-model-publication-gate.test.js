import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateAdaptiveModelBlendBps,
  shouldPublishInternalSoccerMarket
} from "../src/sportsbook-next/internal-soccer-model.js";

test("adaptive model blend is zero until both teams have verified history",()=>{
  assert.equal(calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches:0,awayMatches:10
  }),0);
  assert.equal(calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches:10,awayMatches:0
  }),0);
  assert.equal(calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches:10,awayMatches:10
  }),1000);
});

test("adaptive model blend scales with the weaker team's sample reliability",()=>{
  const blend=calculateAdaptiveModelBlendBps({
    baseBlendBps:1000,homeMatches:3,awayMatches:10,priorMatches:10
  });
  assert.equal(blend,547);
});

test("FT model-only markets require at least three verified matches for both teams",()=>{
  const base={periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:false};
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:2,awayMatches:10}),false);
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:3,awayMatches:3}),true);
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:0,awayMatches:0}),false);
});

test("HT 1X2 requires a valid Regular v1 baseline and HT AH/O-U remain closed",()=>{
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:false,
    homeMatches:20,awayMatches:20
  }),false);
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:true,
    homeMatches:0,awayMatches:0
  }),true);
  for(const marketCode of ["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"]){
    assert.equal(shouldPublishInternalSoccerMarket({
      periodCode:"HT",marketCode,hasBaseline:true,homeMatches:20,awayMatches:20
    }),false);
  }
});

test("publication gate rejects unsupported periods",()=>{
  assert.throws(()=>shouldPublishInternalSoccerMarket({
    periodCode:"LIVE",marketCode:"SOCCER_1X2_3WAY",hasBaseline:true
  }),{message:"INTERNAL_MODEL_PUBLICATION_PERIOD_INVALID"});
});
