import test from "node:test";
import assert from "node:assert/strict";
import { shouldPublishInternalSoccerMarket } from "../src/sportsbook-next/internal-soccer-model.js";

test("FT model-only markets require at least three verified matches for both teams",()=>{
  const base={periodCode:"FT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:false};
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:2,awayMatches:10}),false);
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:3,awayMatches:3}),true);
  assert.equal(shouldPublishInternalSoccerMarket({...base,homeMatches:0,awayMatches:0}),false);
});

test("all HT markets remain closed until the internal first-half model is calibrated",()=>{
  for(const marketCode of ["SOCCER_1X2_3WAY","SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"]){
    assert.equal(shouldPublishInternalSoccerMarket({
      periodCode:"HT",marketCode,homeMatches:20,awayMatches:20
    }),false);
  }
  // A provider baseline cannot bypass the internal model publication gate.
  assert.equal(shouldPublishInternalSoccerMarket({
    periodCode:"HT",marketCode:"SOCCER_1X2_3WAY",hasBaseline:true,
    homeMatches:20,awayMatches:20
  }),false);
});

test("publication gate rejects unsupported periods",()=>{
  assert.throws(()=>shouldPublishInternalSoccerMarket({
    periodCode:"LIVE",marketCode:"SOCCER_1X2_3WAY",hasBaseline:true
  }),{message:"INTERNAL_MODEL_PUBLICATION_PERIOD_INVALID"});
});
