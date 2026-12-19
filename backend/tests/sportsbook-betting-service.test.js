import test from "node:test";
import assert from "node:assert/strict";
import {
  getSportsbookBetLimits,getSportsbookTicketLimits,
  calculateRequiredSportsbookRiskReserve,assertNoPendingSportsbookEventReview
} from "../src/sportsbook-next/betting-service.js";

const env={
  SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR:"10000",
  SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR:"10000000",
  SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR:"100000000",
  SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR:"10000",
  SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR:"2000000",
  SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR:"500000000"
};
test("shared internal ticket limits validate single and parlay stake/payout bounds",()=>{
  const limits=getSportsbookBetLimits(env);
  assert.equal(limits.single.configured,true);
  assert.equal(limits.parlay.configured,true);
  assert.equal(getSportsbookTicketLimits(env,1).kind,"single");
  assert.equal(getSportsbookTicketLimits(env,2).kind,"parlay");
  assert.throws(()=>getSportsbookTicketLimits(env,0),/Jumlah pilihan taruhan tidak valid/);
  assert.equal(calculateRequiredSportsbookRiskReserve(limits),499990000);
});
test("event-scoped result review guard serializes event rows and fails closed on pending review",async()=>{
  const calls=[];
  const cleanClient={query:async(sql,args)=>{calls.push({sql,args});return {rows:[],rowCount:0};}};
  assert.equal(await assertNoPendingSportsbookEventReview(cleanClient,["sr:sport_event:123"]),true);
  assert.equal(calls.length,2);
  assert.match(calls[0].sql,/FOR SHARE/);
  assert.match(calls[1].sql,/sportsbook_v2_result_review_events/);
  const pendingClient={query:async(sql)=>sql.includes("result_review_events")
    ?{rows:[{provider_event_id:"sr:sport_event:123",review_reason:"RESULT_CHANGED"}],rowCount:1}
    :{rows:[],rowCount:0}};
  await assert.rejects(assertNoPendingSportsbookEventReview(pendingClient,["sr:sport_event:123"]),
    error=>error.code==="SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"&&error.status===409);
});
