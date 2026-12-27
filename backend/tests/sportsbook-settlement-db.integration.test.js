import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { settleReadySportsbookTickets, ownerVoidRefundPostponedSportsbookTicket, listSportsbookResultCorrectionReviews, acknowledgeSportsbookResultCorrection, reverseSportsbookSettlement } from "../src/sportsbook-next/settlement-service.js";
import { persistSoccerResultRevisions } from "../src/sportsbook-next/results-repository.js";
import { pool, tx, closeDatabase } from "../src/db.js";
import { assertNoPendingSportsbookEventReview } from "../src/sportsbook-next/betting-service.js";
import { createAuthoritativeQuotaLedger } from "../src/sportsbook-next/authoritative-quota-ledger.js";
import { postTransfer, postSystemTransfer, SYSTEM_ACCOUNTS, verifyLedger } from "../src/ledger.js";
import {
  createInternalSportsbookMarket, createInternalSportsbookTicket,
  recordInternalBetstop
} from "../src/sportsbook-next/internal-market-service.js";

const enabled = process.env.SPORTSBOOK_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE);

test("PostgreSQL executes automatic result verification and ticket settlement transactions", { skip: !enabled }, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const memberId = randomUUID();
  const internalMemberId = randomUUID();
  const stalePriceMemberId = randomUUID();
  const betstopMemberId = randomUUID();
  const actorId = null;
  const fixtureTickets = [];
  const eventIds = [];
  const marketKeys = [];
  let eventCounter = 0;
  const assertCode = (code) => error => error?.code === code;

  // This isolated fixture explicitly closes its pool in finally; disable idle
  // expiry and unref idle sockets so they cannot keep the node:test worker alive.
  pool.options.idleTimeoutMillis = 0;
  pool.options.allowExitOnIdle = true;

  try {
    await pool.query(
      "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
      [memberId, `sportsbook-db-${suffix}`, "integration-test-only"]
    );
    await pool.query(
      "INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance) VALUES($1,$2,$3,'MEMBER',0)",
      [randomUUID(), memberId, `MEMBER:${suffix}`]
    );
    for (const [isolatedMemberId, role] of [
      [internalMemberId, "internal-settlement"],
      [stalePriceMemberId, "stale-price"],
      [betstopMemberId, "betstop-race"]
    ]) {
      await pool.query(
        "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
        [isolatedMemberId, `sportsbook-db-${suffix}-${role}`, "integration-test-only"]
      );
      await pool.query(
        "INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance) VALUES($1,$2,$3,'MEMBER',0)",
        [randomUUID(), isolatedMemberId, `MEMBER:${suffix}:${role}`]
      );
    }
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,'SYSTEM:SPORTSBOOK_HOLD','SYSTEM',0) ON CONFLICT(account_code) DO NOTHING",
      [randomUUID()]
    );
    const hold = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code='SYSTEM:SPORTSBOOK_HOLD'");
    const sourceCode = `SYSTEM:SPORTSBOOK_TEST_SOURCE:${suffix}`;
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,$2,'SYSTEM',0)",
      [randomUUID(), sourceCode]
    );
    const source = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code=$1", [sourceCode]);
    const holdBefore = Number(hold.rows[0].current_balance);
    const sourceBefore = Number(source.rows[0].current_balance);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance+50000 WHERE id=$1", [hold.rows[0].id]);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance-50000 WHERE id=$1", [source.rows[0].id]);
    const seedTransactionId = randomUUID();
    await tx(async client => {
      await client.query(
        "INSERT INTO ledger_transactions(id,transaction_type,reference_type,reference_id,idempotency_key,metadata) VALUES($1,'TEST_SPORTSBOOK_HOLD_SEED','SPORTSBOOK_TEST_SEED',$2,$3,'{}'::jsonb)",
        [seedTransactionId, suffix, `seed:${suffix}`]
      );
      await client.query(
        `INSERT INTO ledger_entries(id,transaction_id,account_id,amount_signed,balance_before,balance_after)
         VALUES($1,$2,$3,-50000,$4,$5),($6,$2,$7,50000,$8,$9)`,
        [randomUUID(), seedTransactionId, source.rows[0].id, sourceBefore, sourceBefore - 50000,
          randomUUID(), hold.rows[0].id, holdBefore, holdBefore + 50000]
      );
    });

    // Seed the internal risk reserve; member funding is performed once below
    // immediately before the GASTERUS-owned internal ticket is accepted.
    await tx(async client => {
      await postSystemTransfer(client, {
        fromCode: sourceCode,
        toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
        amount: 40_000,
        type: "TEST_SPORTSBOOK_RISK_RESERVE_FUNDING",
        referenceType: "SPORTSBOOK_TEST_FUNDING",
        referenceId: suffix,
        idempotencyKey: `sportsbook-test:${suffix}:risk-fund`,
        actorId
      });
    });

    // Exercise the real migration promoter: two outcomes must not activate
    // HT; only a complete home/draw/away bookmaker market may verify it.
    const regularV1Probe = await pool.connect();
    try {
      await regularV1Probe.query("BEGIN");
      const probeEventId = "sr:sport_event:" + Date.now() +
        String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0");
      const probeScheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
      await regularV1Probe.query(
        `INSERT INTO sportsbook_v2_events(
           provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
           snapshot_at,provider_payload
         ) VALUES($1,'sr:sport:1',$2,'not_started','Regular HT Probe Home','Regular HT Probe Away',now(),$3::jsonb)`,
        [probeEventId, probeScheduledAt, JSON.stringify({
          regularV1: {
            scheduled: probeScheduledAt, eventStatus: "not_started",
            startTimeConfirmed: true, replacedBy: null
          }
        })]
      );
      await regularV1Probe.query(
        `INSERT INTO sportsbook_v2_markets(
           provider_event_id,provider_market_key,provider_market_id,market_name,
           is_live,is_active,snapshot_at,provider_generated_at,provider_payload
         ) VALUES($1,'regular-v1:102|1x2_half_time','102','1x2_half_time',
                  FALSE,TRUE,now(),now(),'{"specifiers":""}'::jsonb)`,
        [probeEventId]
      );
      const insertProbePrice = async (fieldId, type, name, odds) => regularV1Probe.query(
        `INSERT INTO sportsbook_v2_prices(
           provider_event_id,provider_market_key,provider_market_id,provider_book_id,
           provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
           outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
         ) VALUES($1,'regular-v1:102|1x2_half_time','102','sr:book:regular-v1-probe',
                  'Regular v1 Probe Book',$2,$3,$4,$5,$6,NULL,TRUE,now(),now(),'{}'::jsonb)`,
        [probeEventId, `field:${fieldId}|${type}`, String(fieldId), type, name, odds]
      );
      await insertProbePrice(3, "home", "Home", "2.100000");
      await insertProbePrice(4, "draw", "Draw", "3.200000");
      const incompletePromotion = await regularV1Probe.query(
        "SELECT public.activate_observed_regular_v1_ht_mappings() AS promoted"
      );
      assert.equal(Number(incompletePromotion.rows[0].promoted), 0);
      await insertProbePrice(5, "away", "Away", "3.500000");
      const completePromotion = await regularV1Probe.query(
        "SELECT public.activate_observed_regular_v1_ht_mappings() AS promoted"
      );
      assert.equal(Number(completePromotion.rows[0].promoted), 1);
      const promotedMapping = await regularV1Probe.query(
        `SELECT mapping_status,enabled,mapping_version,outcomes,
                provider_definition->>'verification_source' AS verification_source
         FROM sportsbook_v2_provider_market_mappings
         WHERE provider_product='oddscomparison-regular-v1'
           AND sport_id='sr:sport:1' AND provider_market_id='102'
           AND provider_market_name='1x2_half_time' AND period_code='HT'`
      );
      assert.equal(promotedMapping.rows[0].mapping_status, "VERIFIED");
      assert.equal(promotedMapping.rows[0].enabled, true);
      assert.ok(Number(promotedMapping.rows[0].mapping_version) >= 2);
      assert.deepEqual(promotedMapping.rows[0].outcomes, {
        HOME: "HOME", DRAW: "DRAW", AWAY: "AWAY"
      });
      assert.equal(promotedMapping.rows[0].verification_source,
        "observed_regular_v1_schedule_payload");
    } finally {
      await regularV1Probe.query("ROLLBACK").catch(() => {});
      regularV1Probe.release();
    }

    // Exercise the actual GASTERUS-owned price publication and member bet path
    // against PostgreSQL. No Odds Comparison client, price rows or bookmaker mapping
    // are supplied to this path.
    const internalEventId = `sr:sport_event:${Date.now()}9002`;
    const internalScheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    eventIds.push(internalEventId);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_generated_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Internal Home','Internal Away',now(),now(),$3::jsonb)`,
      [internalEventId,internalScheduledAt,JSON.stringify({startTimeConfirmed:true})]
    );
    const internalMarket = await createInternalSportsbookMarket({
      actorId: memberId,
      input: {
        providerEventId: internalEventId,
        marketCode: "SOCCER_1X2_3WAY",
        periodCode: "FT",
        marginBps: 500,
        expirySeconds: 300,
        selections: [
          {selectionCode:"HOME",fairProbability:0.5},
          {selectionCode:"DRAW",fairProbability:0.25},
          {selectionCode:"AWAY",fairProbability:0.25}
        ]
      }
    });
    const publishRequiredCoverage = async providerEventId => {
      await createInternalSportsbookMarket({actorId:memberId,input:{
        providerEventId,marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",periodCode:"FT",
        lineValue:"-0.25",marginBps:500,expirySeconds:300,
        selections:[
          {selectionCode:"HOME_HANDICAP",fairProbability:0.52},
          {selectionCode:"AWAY_HANDICAP",fairProbability:0.48}
        ]
      }});
      await createInternalSportsbookMarket({actorId:memberId,input:{
        providerEventId,marketCode:"SOCCER_TOTALS_2WAY",periodCode:"FT",
        lineValue:"2.5",marginBps:500,expirySeconds:300,
        selections:[
          {selectionCode:"OVER",fairProbability:0.5},
          {selectionCode:"UNDER",fairProbability:0.5}
        ]
      }});
    };
    await publishRequiredCoverage(internalEventId);
    assert.equal(internalMarket.selections.length,3);
    assert.ok(internalMarket.selections.every(item=>item.internalSelectionId));
    const homeSelection = internalMarket.selections.find(item=>item.key==="HOME");
    const expectedInternalPayout = Math.floor(10_000 * Number(homeSelection.oddsDecimal));
    await tx(async client=>{
      await postTransfer(client,{
        memberId:internalMemberId,systemCode:sourceCode,memberDelta:10_000,
        type:"TEST_INTERNAL_SPORTSBOOK_MEMBER_FUNDING",
        referenceType:"SPORTSBOOK_TEST_FUNDING",referenceId:suffix,
        idempotencyKey:`sportsbook-test:${suffix}:internal-member-fund`,
        actorId
      });
    });
    const internalSession = {
      userId:internalMemberId,
      createdAt:new Date(Date.now()-10_000).toISOString()
    };
    const internalEnv = {
      SPORTSBOOK_BET_ACCEPTANCE_ENABLED:"true",
      SPORTSBOOK_TARGET_JURISDICTION:"SG",
      SPORTSBOOK_REAL_MONEY_LEGAL_APPROVED:"true",
      SPORTSBOOK_LEGAL_APPROVAL_REFERENCE:"isolated-ci-fixture-only",
      SPORTSBOOK_SETTLEMENT_ENABLED:"true",
      SPORTSBOOK_MARKET_PUBLICATION_ENABLED:"true",
      SPORTSBOOK_SETTLEMENT_POLL_SECONDS:"15",
      SPORTSBOOK_MAX_STAKE:"10000",
      SPORTSBOOK_MAX_MEMBER_EXPOSURE:"50000",
      SPORTSBOOK_MAX_MARKET_LIABILITY:"50000",
      SPORTSBOOK_MAX_EVENT_LIABILITY:"100000",
      SPORTRADAR_API_KEY:"integration-test-key",
      SPORTRADAR_SOCCER_API_KEY:"integration-test-key",
      SPORTRADAR_SOCCER_ENABLED:"true",
      SPORTRADAR_SOCCER_ACCESS_LEVEL:"trial",
      SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS:"800",
      SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE:"0",
      SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED:"true",
      SPORTRADAR_SOCCER_POLL_MINUTES:"60",
      SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS:"2",
      SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS:"7",
      SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR:"10000",
      SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR:"10000",
      SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR:"21000",
      SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR:"10000",
      SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR:"10000",
      SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR:"21000"
    };
    // Readiness now reads the authoritative PostgreSQL quota ledger; seed
    // the isolated CI account instead of relying on a disposable Redis cache.
    const soccerQuotaAccountKey = "sportradar:soccer-v4:provider";
    const soccerQuotaLedger = createAuthoritativeQuotaLedger({ pool });
    await soccerQuotaLedger.ensureAccount({
      accountKey:soccerQuotaAccountKey,providerProduct:"SOCCER_V4",
      budgetScope:"PROVIDER",quotaLimit:800,safetyFloor:200
    });
    const soccerQuotaUsage = await soccerQuotaLedger.getUsage({accountKey:soccerQuotaAccountKey});
    if (!soccerQuotaUsage.bootstrapped) {
      await soccerQuotaLedger.bootstrapAccount({
        accountKey:soccerQuotaAccountKey,baselineCalls:0,capturedAt:new Date(),
        evidenceNote:"Isolated PostgreSQL sportsbook settlement integration bootstrap",
        createdBy:"github-actions-ci"
      });
    }
    const internalNow = new Date().toISOString();
    const internalReadinessValues = new Map([
      ["sportradar:quota-ledger:sportradar:soccer-v4:provider:usage",JSON.stringify({source:"postgresql",usedCalls:0,quotaLimit:800,cachedAt:internalNow})],
      ["sportsbook:soccer-v4:status:v1",JSON.stringify({cycleComplete:true})],
      ["sportsbook:soccer-v4:worker-heartbeat:v1",internalNow],
      ["sportsbook:soccer-v4:fixture-status:v1",JSON.stringify({healthy:true,complete:true,events:1,incidents:0})],
      ["sportsbook:soccer-v4:fixture-heartbeat:v1",internalNow],
      ["sportsbook:settlement:status:v1",JSON.stringify({healthy:true,summary:{liquidityBlocked:0}})],
      ["sportsbook:settlement:heartbeat:v1",internalNow],
      ["sportsbook:internal-model:status:v1",JSON.stringify({healthy:true})],
      ["sportsbook:internal-model:heartbeat:v1",internalNow]
    ]);
    const internalReadinessRedis = {
      get:async key=>internalReadinessValues.get(key)??null,
      eval:async()=>[0]
    };
    const internalInput = {
      stake:10_000,
      idempotencyKey:`sportsbook-internal:${suffix}:one`,
      legs:[{
        providerEventId:internalEventId,
        internalMarketId:internalMarket.marketId,
        internalSelectionId:homeSelection.internalSelectionId,
        expectedOdds:homeSelection.oddsDecimal
      }]
    };
    const internalAccepted = await createInternalSportsbookTicket(
      internalSession,internalInput,{redis:internalReadinessRedis,env:internalEnv,ip:"127.0.0.1"}
    );
    fixtureTickets.push(internalAccepted.id);
    assert.equal(internalAccepted.status,"OPEN");
    assert.equal(internalAccepted.duplicate,false);
    assert.equal(internalAccepted.stake,10_000);
    assert.equal(internalAccepted.potentialPayout,expectedInternalPayout);
    assert.equal(internalAccepted.balanceBefore,10_000);
    assert.equal(internalAccepted.balanceAfter,0);

    // Exercise the same event-row guard used by ticket acceptance against the
    // real betstop transaction. Betstop queues first; the acceptance guard must
    // wait, then acceptance must reject the suspended market without a debit.
    const betstopRaceEventId = `sr:sport_event:${Date.now()}9003`;
    const betstopRaceScheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    eventIds.push(betstopRaceEventId);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_generated_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Betstop Race Home','Betstop Race Away',now(),now(),$3::jsonb)`,
      [betstopRaceEventId,betstopRaceScheduledAt,JSON.stringify({startTimeConfirmed:true})]
    );
    const betstopRaceMarket = await createInternalSportsbookMarket({
      actorId:memberId,
      input:{
        providerEventId:betstopRaceEventId,
        marketCode:"SOCCER_1X2_3WAY",
        periodCode:"FT",
        marginBps:500,
        expirySeconds:300,
        selections:[
          {selectionCode:"HOME",fairProbability:0.5},
          {selectionCode:"DRAW",fairProbability:0.25},
          {selectionCode:"AWAY",fairProbability:0.25}
        ]
      }
    });
    await publishRequiredCoverage(betstopRaceEventId);
    const betstopRaceHome = betstopRaceMarket.selections.find(item=>item.key==="HOME");
    await tx(async client=>{
      await postTransfer(client,{
        memberId:betstopMemberId,systemCode:sourceCode,memberDelta:10_000,
        type:"TEST_BETSTOP_RACE_MEMBER_FUNDING",
        referenceType:"SPORTSBOOK_TEST_FUNDING",referenceId:suffix,
        idempotencyKey:`sportsbook-test:${suffix}:betstop-race-member-fund`,
        actorId
      });
    });
    const betstopRaceSession = {
      userId:betstopMemberId,
      createdAt:new Date(Date.now()-10_000).toISOString()
    };
    const betstopRaceInput = {
      stake:10_000,
      idempotencyKey:`sportsbook-internal:${suffix}:betstop-race`,
      legs:[{
        providerEventId:betstopRaceEventId,
        internalMarketId:betstopRaceMarket.marketId,
        internalSelectionId:betstopRaceHome.internalSelectionId,
        expectedOdds:betstopRaceHome.oddsDecimal
      }]
    };
    const connectionOptions = {
      connectionString:process.env.DATABASE_URL_OVERRIDE||process.env.DATABASE_URL,
      ssl:pool.options.ssl,
      connectionTimeoutMillis:10_000
    };
    let settlementCheckpointNo = 0;
    const runPgCheckpoint = async (label, operation) => {
      const startedAt = Date.now();
      console.error("SPORTSBOOK_SETTLEMENT_CHECKPOINT_START", JSON.stringify({label}));
      let diagnosticPromise = null;
      const diagnosticTimer = setTimeout(() => {
        diagnosticPromise = (async () => {
          const diagnosticClient = new pg.Client({
            ...connectionOptions,
            connectionTimeoutMillis:5_000,
            application_name:"gasterus-settlement-test-diagnostics"
          });
          try {
            await diagnosticClient.connect();
            const activity = await diagnosticClient.query(`
              SELECT pid,application_name,state,wait_event_type,wait_event,
                     ROUND(EXTRACT(EPOCH FROM (now()-query_start))::numeric,3) AS query_age_seconds,
                     LEFT(query,500) AS query
              FROM pg_stat_activity
              WHERE datname=current_database() AND pid<>pg_backend_pid()
              ORDER BY query_start NULLS LAST
            `);
            console.error("SPORTSBOOK_SETTLEMENT_PG_ACTIVITY", JSON.stringify({
              label, activeQueries:activity.rows
            }));
          } catch (error) {
            console.error("SPORTSBOOK_SETTLEMENT_PG_ACTIVITY_FAILED", JSON.stringify({
              label, code:error?.code||null, message:error?.message||String(error)
            }));
          } finally {
            await diagnosticClient.end().catch(()=>{});
          }
        })();
      },3_000);
      try {
        const result = await operation();
        console.error("SPORTSBOOK_SETTLEMENT_CHECKPOINT_COMPLETE", JSON.stringify({
          label, elapsedMs:Date.now()-startedAt
        }));
        return result;
      } catch (error) {
        console.error("SPORTSBOOK_SETTLEMENT_CHECKPOINT_FAILED", JSON.stringify({
          label, elapsedMs:Date.now()-startedAt,
          code:error?.code||null, message:error?.message||String(error)
        }));
        throw error;
      } finally {
        clearTimeout(diagnosticTimer);
        if (diagnosticPromise) await diagnosticPromise;
      }
    };
    const settleWithCheckpoint = () => runPgCheckpoint(
      `settleReadySportsbookTickets#${++settlementCheckpointNo}`,
      () => settleReadySportsbookTickets({limit:50,actorId})
    );
    const blocker = new pg.Client({
      ...connectionOptions,
      application_name:"gasterus-betstop-race-barrier"
    });
    const acceptanceGuard = new pg.Client({
      ...connectionOptions,
      application_name:"gasterus-betstop-acceptance-guard"
    });
    let blockerInTransaction = false;
    let guardInTransaction = false;
    let betstopPromise = null;
    let guardPromise = null;
    const waitForBlockedStatement = async fragment => {
      const deadline = Date.now()+5_000;
      while(Date.now()<deadline){
        await blocker.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await blocker.query(
          `SELECT EXISTS(
             SELECT 1 FROM pg_stat_activity
             WHERE pid<>pg_backend_pid()
               AND datname=current_database()
               AND wait_event_type='Lock'
               AND query ILIKE $1
           ) AS waiting`,
          [`%${fragment}%`]
        );
        if(waiting.rows[0]?.waiting===true)return true;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      return false;
    };
    try{
      await blocker.connect();
      await acceptanceGuard.connect();
      await blocker.query("BEGIN");
      blockerInTransaction = true;
      await blocker.query(
        "SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1 FOR UPDATE",
        [betstopRaceEventId]
      );
      betstopPromise = recordInternalBetstop({
        eventId:betstopRaceEventId,
        incidentType:"GOAL",
        reason:"CI deterministic goal incident race",
        sourceEventKey:`ci-betstop:${suffix}:goal`
      }).then(value=>({value}),error=>({error}));
      assert.equal(
        await waitForBlockedStatement("FOR UPDATE"),
        true,
        "recordInternalBetstop must wait on the event row held by the test barrier"
      );
      await acceptanceGuard.query("BEGIN");
      guardInTransaction = true;
      guardPromise = assertNoPendingSportsbookEventReview(
        acceptanceGuard,[betstopRaceEventId]
      ).then(value=>({value}),error=>({error}));
      assert.equal(
        await waitForBlockedStatement("FOR SHARE"),
        true,
        "the acceptance event guard must wait behind the queued betstop transaction"
      );
      await blocker.query("COMMIT");
      blockerInTransaction = false;
      const betstopOutcome = await betstopPromise;
      assert.ifError(betstopOutcome.error);
      assert.equal(betstopOutcome.value.active,true);
      const guardOutcome = await guardPromise;
      assert.ifError(guardOutcome.error);
      assert.equal(guardOutcome.value,true);
      await acceptanceGuard.query("COMMIT");
      guardInTransaction = false;
      await assert.rejects(
        createInternalSportsbookTicket(
          betstopRaceSession,betstopRaceInput,
          {redis:internalReadinessRedis,env:internalEnv,ip:"127.0.0.1"}
        ),
        error=>error?.code==="INTERNAL_MARKET_NOT_ACTIVE"
      );
      const rejectedTicket = await pool.query(
        "SELECT id FROM sportsbook_v2_tickets WHERE member_id=$1 AND idempotency_key=$2",
        [betstopMemberId,betstopRaceInput.idempotencyKey]
      );
      assert.equal(rejectedTicket.rowCount,0,"betstop race must not create or debit a ticket");
      const betstopRaceBalance = await pool.query(
        "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
        [betstopMemberId]
      );
      assert.equal(Number(betstopRaceBalance.rows[0].current_balance),10_000);
    }finally{
      if(blockerInTransaction)await blocker.query("ROLLBACK").catch(()=>{});
      if(betstopPromise)await betstopPromise.catch(()=>{});
      if(guardPromise)await guardPromise.catch(()=>{});
      if(guardInTransaction)await acceptanceGuard.query("ROLLBACK").catch(()=>{});
      await blocker.end().catch(()=>{});
      await acceptanceGuard.end().catch(()=>{});
    }
    const internalLeg = await pool.query(
      `SELECT internal_market_id,internal_selection_id,pricing_source,market_code,
              outcome_code,settlement_rule,line_value,period_code
       FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1`,
      [internalAccepted.id]
    );
    assert.equal(internalLeg.rows[0].internal_market_id,internalMarket.marketId);
    assert.equal(internalLeg.rows[0].internal_selection_id,homeSelection.internalSelectionId);
    assert.equal(internalLeg.rows[0].pricing_source,"gasterus-internal");
    assert.equal(internalLeg.rows[0].market_code,"SOCCER_1X2_3WAY");
    assert.equal(internalLeg.rows[0].outcome_code,"HOME");
    const internalMarketBridge = await pool.query(
      `SELECT provider_market_id,provider_payload
       FROM sportsbook_v2_markets
       WHERE provider_event_id=$1 AND provider_market_key=$2`,
      [internalEventId,"internal:"+internalMarket.marketId]
    );
    assert.equal(internalMarketBridge.rowCount,1,
      "Internal tickets retain the legacy composite market FK through an identity-only bridge.");
    assert.equal(internalMarketBridge.rows[0].provider_payload.source,"gasterus-internal");
    const internalExposureBeforeSettlement = await pool.query(
      `SELECT stake_total,gross_liability FROM sportsbook_internal_exposure
       WHERE market_id=$1 AND selection_id=$2`,
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );
    assert.equal(Number(internalExposureBeforeSettlement.rows[0].stake_total),10_000);
    assert.equal(Number(internalExposureBeforeSettlement.rows[0].gross_liability),expectedInternalPayout-10_000);
    const internalMemberBalance = async () => {
      const result=await pool.query("SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",[internalMemberId]);
      return Number(result.rows[0].current_balance);
    };
    assert.equal(await internalMemberBalance(),0);
    const internalDuplicate = await createInternalSportsbookTicket(
      internalSession,{...internalInput},{env:{...internalEnv,SPORTSBOOK_BET_ACCEPTANCE_ENABLED:"false"}}
    );
    assert.equal(internalDuplicate.duplicate,true);
    assert.equal(internalDuplicate.id,internalAccepted.id);
    assert.equal(await internalMemberBalance(),0);
    const internalTicketTransactions = await pool.query(
      `SELECT transaction_type FROM ledger_transactions
       WHERE reference_type='SPORTSBOOK_TICKET' AND reference_id=$1
       ORDER BY transaction_type`,
      [internalAccepted.id]
    );
    assert.deepEqual(internalTicketTransactions.rows.map(row=>row.transaction_type),[
      "SPORTSBOOK_BET_PLACED","SPORTSBOOK_PAYOUT_RESERVE"
    ]);
    const internalRiskReserved = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE account_code=$1",      [SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE]
    );
    assert.ok(Number(internalRiskReserved.rows[0].current_balance)>=0);

    // Re-publishing the same market changes its current price. A stale price must
    // be rejected before any second balance mutation.
    const repricedMarket = await createInternalSportsbookMarket({
      actorId:memberId,
      input:{
        providerEventId:internalEventId,marketCode:"SOCCER_1X2_3WAY",
        periodCode:"FT",marginBps:500,expirySeconds:300,
        selections:[
          {selectionCode:"HOME",fairProbability:0.52},
          {selectionCode:"DRAW",fairProbability:0.24},
          {selectionCode:"AWAY",fairProbability:0.24}
        ]
      }
    });
    const repricedHome = repricedMarket.selections.find(item=>item.key==="HOME");
    assert.notEqual(repricedHome.oddsDecimal,homeSelection.oddsDecimal);
    await tx(async client=>{
      await postTransfer(client,{
        memberId:stalePriceMemberId,systemCode:sourceCode,memberDelta:10_000,
        type:"TEST_INTERNAL_SPORTSBOOK_STALE_PRICE_FUNDING",
        referenceType:"SPORTSBOOK_TEST_FUNDING",referenceId:suffix,
        idempotencyKey:`sportsbook-test:${suffix}:stale-price-fund`,actorId
      });
    });
    const stalePriceSession = {...internalSession,userId:stalePriceMemberId};
    const incompleteEventId=`sr:sport_event:${Date.now()}9005`;
    eventIds.push(incompleteEventId);
    const incompleteScheduledAt=new Date(Date.now()+48*60*60*1000).toISOString();
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_generated_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Incomplete Home','Incomplete Away',now(),now(),$3::jsonb)`,
      [incompleteEventId,incompleteScheduledAt,JSON.stringify({startTimeConfirmed:true})]
    );
    const incompleteMarket=await createInternalSportsbookMarket({actorId:memberId,input:{
      providerEventId:incompleteEventId,marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",
      marginBps:500,expirySeconds:300,
      selections:[
        {selectionCode:"HOME",fairProbability:0.5},
        {selectionCode:"DRAW",fairProbability:0.25},
        {selectionCode:"AWAY",fairProbability:0.25}
      ]
    }});
    const incompleteHome=incompleteMarket.selections.find(item=>item.key==="HOME");
    await assert.rejects(
      createInternalSportsbookTicket(stalePriceSession,{
        stake:10_000,idempotencyKey:`sportsbook-internal:${suffix}:incomplete-fixture`,
        legs:[{
          providerEventId:incompleteEventId,internalMarketId:incompleteMarket.marketId,
          internalSelectionId:incompleteHome.internalSelectionId,expectedOdds:incompleteHome.oddsDecimal
        }]
      },{redis:internalReadinessRedis,env:internalEnv}),
      assertCode("SPORTSBOOK_FIXTURE_MARKET_COVERAGE_INCOMPLETE")
    );
    const incompleteBalance=await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",[stalePriceMemberId]
    );
    assert.equal(Number(incompleteBalance.rows[0].current_balance),10_000,
      "An incomplete fixture must be rejected before any ledger debit.");

    // A MODEL market without a current provider-baseline audit record must fail closed
    // both when it is the selected leg and when it is another required FT market.
    const modelEvidenceEventId=`sr:sport_event:${Date.now()}9006`;
    eventIds.push(modelEvidenceEventId);
    const modelEvidenceScheduledAt=new Date(Date.now()+48*60*60*1000).toISOString();
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_generated_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Evidence Home','Evidence Away',now(),now(),$3::jsonb)`,
      [modelEvidenceEventId,modelEvidenceScheduledAt,JSON.stringify({startTimeConfirmed:true})]
    );
    const modelEvidenceMarket=await createInternalSportsbookMarket({actorId:memberId,input:{
      providerEventId:modelEvidenceEventId,marketCode:"SOCCER_1X2_3WAY",periodCode:"FT",
      marginBps:500,expirySeconds:300,
      selections:[
        {selectionCode:"HOME",fairProbability:0.5},
        {selectionCode:"DRAW",fairProbability:0.25},
        {selectionCode:"AWAY",fairProbability:0.25}
      ]
    }});
    await publishRequiredCoverage(modelEvidenceEventId);
    const modelCoverageMarket=await pool.query(
      "SELECT id FROM sportsbook_internal_markets WHERE provider_event_id=$1 AND market_code='SOCCER_ASIAN_HANDICAP_2WAY'",
      [modelEvidenceEventId]
    );
    assert.equal(modelCoverageMarket.rowCount,1);
    await pool.query("UPDATE sportsbook_internal_markets SET odds_origin='MODEL' WHERE id=$1",[modelCoverageMarket.rows[0].id]);
    const modelEvidenceHome=modelEvidenceMarket.selections.find(item=>item.key==="HOME");
    const modelEvidenceInput={
      stake:10_000,idempotencyKey:`sportsbook-internal:${suffix}:model-evidence-coverage`,
      legs:[{
        providerEventId:modelEvidenceEventId,internalMarketId:modelEvidenceMarket.marketId,
        internalSelectionId:modelEvidenceHome.internalSelectionId,expectedOdds:modelEvidenceHome.oddsDecimal
      }]
    };
    await assert.rejects(
      createInternalSportsbookTicket(stalePriceSession,modelEvidenceInput,{redis:internalReadinessRedis,env:internalEnv}),
      assertCode("SPORTSBOOK_FIXTURE_MARKET_COVERAGE_INCOMPLETE")
    );
    await pool.query("UPDATE sportsbook_internal_markets SET odds_origin='MODEL' WHERE id=$1",[modelEvidenceMarket.marketId]);
    await assert.rejects(
      createInternalSportsbookTicket(stalePriceSession,{
        ...modelEvidenceInput,idempotencyKey:`sportsbook-internal:${suffix}:model-evidence-selected`
      },{redis:internalReadinessRedis,env:internalEnv}),
      assertCode("INTERNAL_PRICING_EVIDENCE_INVALID")
    );
    const modelEvidenceBalance=await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",[stalePriceMemberId]
    );
    assert.equal(Number(modelEvidenceBalance.rows[0].current_balance),10_000,
      "Missing model baseline evidence must reject before any ledger debit.");

    await assert.rejects(
      createInternalSportsbookTicket(stalePriceSession,{
        ...internalInput,idempotencyKey:`sportsbook-internal:${suffix}:stale-price`
      },{redis:internalReadinessRedis,env:internalEnv}),
      assertCode("SPORTSBOOK_PRICE_CHANGED")
    );
    const stalePriceBalance = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",[stalePriceMemberId]
    );
    assert.equal(Number(stalePriceBalance.rows[0].current_balance),10_000,
      "A stale internal price must not debit the isolated stale-price test account.");
    // Two simultaneous requests with the same member/idempotency key must create
    // exactly one ticket and exactly one pair of ledger postings.
    // Launch both requests together without a readiness barrier. The idempotency
    // lookup may serialize the second request before readiness; waiting for both
    // requests to reach readiness creates an artificial unresolved Promise.
    const concurrentReadinessRedis = internalReadinessRedis;
    const concurrentEventId=`sr:sport_event:${Date.now()}9004`;
    const concurrentScheduledAt=new Date(Date.now()+48*60*60*1000).toISOString();
    eventIds.push(concurrentEventId);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_generated_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Concurrent Home','Concurrent Away',now(),now(),$3::jsonb)`,
      [concurrentEventId,concurrentScheduledAt,JSON.stringify({startTimeConfirmed:true})]
    );
    const concurrentMarket=await createInternalSportsbookMarket({
      actorId:memberId,
      input:{
        providerEventId:concurrentEventId,
        marketCode:"SOCCER_1X2_3WAY",
        periodCode:"FT",
        marginBps:500,
        expirySeconds:300,
        selections:[
          {selectionCode:"HOME",fairProbability:0.5},
          {selectionCode:"DRAW",fairProbability:0.25},
          {selectionCode:"AWAY",fairProbability:0.25}
        ]
      }
    });
    await publishRequiredCoverage(concurrentEventId);
    const concurrentHome=concurrentMarket.selections.find(item=>item.key==="HOME");
    const concurrentInput={
      ...internalInput,
      idempotencyKey:`sportsbook-internal:${suffix}:concurrent-click`,
      legs:[{
        providerEventId:concurrentEventId,
        internalMarketId:concurrentMarket.marketId,
        internalSelectionId:concurrentHome.internalSelectionId,
        expectedOdds:concurrentHome.oddsDecimal
      }]
    };
    const concurrentSession={...internalSession,userId:stalePriceMemberId};
    const concurrentAcceptances=await runPgCheckpoint(
      "concurrent-idempotency-acceptance",
      () => Promise.all([
        createInternalSportsbookTicket(concurrentSession,concurrentInput,{
          redis:concurrentReadinessRedis,env:internalEnv,ip:"127.0.0.1"
        }),
        createInternalSportsbookTicket(concurrentSession,{...concurrentInput},{
          redis:concurrentReadinessRedis,env:internalEnv,ip:"127.0.0.1"
        })
      ])
    );
    assert.deepEqual(concurrentAcceptances.map(item=>item.duplicate).sort(),[false,true]);
    assert.equal(concurrentAcceptances[0].id,concurrentAcceptances[1].id);
    const concurrentTicketCount=await pool.query(
      "SELECT COUNT(*)::int AS count FROM sportsbook_v2_tickets WHERE member_id=$1 AND idempotency_key=$2",
      [stalePriceMemberId,concurrentInput.idempotencyKey]
    );
    assert.equal(concurrentTicketCount.rows[0].count,1);
    const concurrentLedgerCount=await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET' AND reference_id=$1",
      [concurrentAcceptances[0].id]
    );
    assert.equal(concurrentLedgerCount.rows[0].count,2);
    const concurrentBalance=await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [stalePriceMemberId]
    );
    assert.equal(Number(concurrentBalance.rows[0].current_balance),0);
    const concurrentLedger=await verifyLedger(pool);
    assert.equal(concurrentLedger.balanced,true,JSON.stringify(concurrentLedger));

    // An unchanged price is still unbettable after its explicit odds expiry.
    await tx(async client=>{
      await postTransfer(client,{
        memberId:stalePriceMemberId,systemCode:sourceCode,memberDelta:10_000,
        type:"TEST_INTERNAL_SPORTSBOOK_EXPIRED_PRICE_FUNDING",
        referenceType:"SPORTSBOOK_TEST_FUNDING",referenceId:suffix,
        idempotencyKey:`sportsbook-test:${suffix}:expired-price-fund`,actorId
      });
    });
    const currentExpiredSelection=await pool.query(
      "SELECT odds_decimal::text AS odds_decimal FROM sportsbook_internal_selections WHERE id=$1 AND market_id=$2",
      [concurrentHome.internalSelectionId,concurrentMarket.marketId]
    );
    assert.equal(currentExpiredSelection.rowCount,1);
    await pool.query(
      "UPDATE sportsbook_internal_markets SET odds_expires_at=now()-interval '1 second' WHERE id=$1",
      [concurrentMarket.marketId]
    );
    await assert.rejects(
      createInternalSportsbookTicket(concurrentSession,{
        ...concurrentInput,
        idempotencyKey:`sportsbook-internal:${suffix}:expired-price`,
        legs:[{
          providerEventId:concurrentEventId,
          internalMarketId:concurrentMarket.marketId,
          internalSelectionId:concurrentHome.internalSelectionId,
          expectedOdds:currentExpiredSelection.rows[0].odds_decimal
        }]
      },{redis:internalReadinessRedis,env:internalEnv,ip:"127.0.0.1"}),
      assertCode("INTERNAL_ODDS_EXPIRED")
    );
    const expiredPriceBalance=await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [stalePriceMemberId]
    );
    assert.equal(Number(expiredPriceBalance.rows[0].current_balance),10_000);
    const expiredPriceTicketCount=await pool.query(
      "SELECT COUNT(*)::int AS count FROM sportsbook_v2_tickets WHERE member_id=$1 AND idempotency_key=$2",
      [stalePriceMemberId,`sportsbook-internal:${suffix}:expired-price`]
    );
    assert.equal(expiredPriceTicketCount.rows[0].count,0);

    const finalInternalLedger = await verifyLedger(pool);
    assert.equal(finalInternalLedger.balanced,true,JSON.stringify(finalInternalLedger));

    async function addEvent(label, { status = "closed", home = 2, away = 1, matchStatus = "ended", marketId = "sr:market:1" } = {}) {
      const eventId = `sr:sport_event:${Date.now()}${++eventCounter}`;
      const marketKey = `market:${suffix}:${label}`;
      eventIds.push(eventId);
      marketKeys.push(marketKey);
      await pool.query(
        "INSERT INTO sportsbook_v2_events(provider_event_id,sport_id,snapshot_at,event_status) VALUES($1,'sr:sport:1',now(),$2)",
        [eventId, status]
      );
      await pool.query(
        "INSERT INTO sportsbook_v2_markets(provider_event_id,provider_market_key,provider_market_id,snapshot_at) VALUES($1,$2,$3,now())",
        [eventId, marketKey, marketId]
      );
      return { eventId, marketKey, status, home, away, matchStatus };
    }

    async function addTicket(label, legs, {
      stake = 1000, potential = 2000, status = "OPEN"
    } = {}) {
      const ticketId = randomUUID();
      fixtureTickets.push(ticketId);
      await pool.query(
        `INSERT INTO sportsbook_v2_tickets(
          id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
          balance_before,balance_after
        ) VALUES($1,$2,$3,$4,$5,$6,$8,$7,0,0)`,
        [ticketId, `DB-${suffix}-${label}`, memberId, stake, potential / stake,
          potential, `key-${suffix}-${label}`, status]
      );
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        await pool.query(
          `INSERT INTO sportsbook_v2_ticket_legs(
            id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
            provider_book_id,provider_selection_key,accepted_odds,source_updated_at,
            market_code,outcome_code,settlement_rule,line_value,period_code
          ) VALUES($1,$2,$3,$4,$5,$6,'db-test-book',$7,$8,now(),
                   $9,$10,$11,$12,$13)`,
          [randomUUID(), ticketId, i + 1, leg.eventId, leg.marketKey,
            leg.marketId || "sr:market:1", `selection-${label}-${i}`,
            leg.odds || "2.000000", leg.marketCode || "SOCCER_1X2_3WAY",
            leg.outcome || "HOME", leg.settlementRule || leg.marketCode || "SOCCER_1X2_3WAY",
            leg.lineValue ?? null, leg.periodCode || "FT"]
        );
        if (leg.result) {
          await pool.query(
            `INSERT INTO sportsbook_v2_event_results(
              provider_event_id,result_source,event_status,home_score,away_score,
              source_updated_at,received_at,verified,provider_payload
            ) VALUES($1,'sportradar-soccer-v4',$2,$3,$4,now(),now(),$5,$6::jsonb)
            ON CONFLICT(provider_event_id) DO UPDATE SET
              result_source=EXCLUDED.result_source,event_status=EXCLUDED.event_status,
              home_score=EXCLUDED.home_score,away_score=EXCLUDED.away_score,
              source_updated_at=EXCLUDED.source_updated_at,received_at=EXCLUDED.received_at,
              verified=EXCLUDED.verified,provider_payload=EXCLUDED.provider_payload`,
            [leg.eventId, leg.result.status, ["cancelled", "abandoned", "postponed"].includes(leg.result.status) ? null : leg.result.home,
              ["cancelled", "abandoned", "postponed"].includes(leg.result.status) ? null : leg.result.away,
              leg.result.verified !== false,
              JSON.stringify({
                sport_event_status: {
                  status: leg.result.status, match_status: leg.result.matchStatus || null,
                  home_normaltime_score: leg.result.home, away_normaltime_score: leg.result.away,
                  ...(Array.isArray(leg.result.periodScores) ? { period_scores: leg.result.periodScores } : {})
                },
                soccer_v4: {
                  replaced_by: leg.result.replacedBy || null,
                  score_period: "NORMAL_TIME",
                  validation_required: leg.result.validationRequired === true,
                  validation_reason: leg.result.validationReason || null
                }
              })]
          );
        }
      }
      return ticketId;
    }

    // Provider-confirmed postponed/abandoned statuses require an audited Owner action.
    const abandonedEvent = await addEvent("automatic-abandoned", {
      status: "abandoned", home: null, away: null, matchStatus: null
    });
    const abandonedTicket = await addTicket("automatic-abandoned", [{
      ...abandonedEvent, result: { status: "abandoned", home: null, away: null }
    }]);
    const postponedEvent = await addEvent("automatic-postponed", {
      status: "postponed", home: null, away: null, matchStatus: null
    });
    const postponedTicket = await addTicket("automatic-postponed", [{
      ...postponedEvent, result: { status: "postponed", home: null, away: null }
    }]);
    const mixedAbandonedEvent = await addEvent("mixed-abandoned-leg", {
      status:"abandoned",home:null,away:null,matchStatus:"abandoned"
    });
    const mixedHealthyEvent = await addEvent("mixed-healthy-leg", {
      status:"closed",home:2,away:1,matchStatus:"ended"
    });
    const mixedReviewTicket = await addTicket("mixed-review-ticket", [
      {...mixedAbandonedEvent,result:{status:"abandoned",home:null,away:null}},
      {...mixedHealthyEvent,result:{status:"closed",home:2,away:1,matchStatus:"ended"}}
    ], {potential:3000});
    const unverifiedEvent = await addEvent("automatic-unverified", {
      status: "closed", home: 2, away: 1, matchStatus: "ended"
    });
    const unverifiedTicket = await addTicket("automatic-unverified", [{
      ...unverifiedEvent,
      result: {
        status: "closed", home: 2, away: 1, verified: false,
        validationRequired: true, validationReason: "normal_time_score_unavailable"
      }
    }]);

    // Settlement: real PostgreSQL rows, locks, ledger postings and idempotency.
    const win = await addEvent("win");
    const loss = await addEvent("loss", { home: 0, away: 2 });
    const draw = await addEvent("draw", { home: 1, away: 1 });
    const cancelled = await addEvent("void", { status: "cancelled", home: null, away: null, matchStatus: null });
    const parlayWin = await addEvent("parlay-win");
    const parlayVoid = await addEvent("parlay-void", { status: "cancelled", home: null, away: null, matchStatus: null });

    const winTicket = await addTicket("win", [{ ...win, odds: "2.000000", result: win }]);
    const lossTicket = await addTicket("loss", [{ ...loss, odds: "2.000000", result: loss }]);
    const drawTicket = await addTicket("draw", [{
      ...draw, odds: "3.000000", outcome: "DRAW", result: draw
    }], { potential: 3000 });
    const voidTicket = await addTicket("void", [{
      ...cancelled, odds: "2.000000", result: { ...cancelled, status: "cancelled" }
    }]);
    const parlayTicket = await addTicket("parlay", [
      { ...parlayWin, odds: "2.000000", result: parlayWin },
      { ...parlayVoid, odds: "1.500000", result: { ...parlayVoid, status: "cancelled" } }
    ], { potential: 3000 });

    const first = await settleWithCheckpoint();
    assert.equal(first.settled, 5);
    assert.equal(first.won, 3);
    assert.equal(first.lost, 1);
    assert.equal(first.void, 1);
    assert.equal(first.manualReview, 3);
    assert.equal(first.reviewPending, 3);

    await assert.rejects(
      assertNoPendingSportsbookEventReview(pool,[abandonedEvent.eventId]),
      error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"
    );
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[win.eventId]),true);
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[mixedHealthyEvent.eventId]),true);
    await assert.rejects(
      assertNoPendingSportsbookEventReview(pool,[mixedAbandonedEvent.eventId]),
      error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"
    );

    const sameOutcomeCorrection = await persistSoccerResultRevisions([{
      eventId: win.eventId,
      source: "sportradar-soccer-v4",
      status: "closed",
      homeScore: 3,
      awayScore: 1,
      scorePeriod: "NORMAL_TIME",
      verified: true,
      payload: {
        sport_event_status: {
          status: "closed", match_status: "ended",
          home_normaltime_score: 3, away_normaltime_score: 1
        }
      }
    }]);
    assert.equal(sameOutcomeCorrection.correctionReviewsFlagged, 1);
    await assert.rejects(
      assertNoPendingSportsbookEventReview(pool,[win.eventId]),
      error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"
    );
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[parlayWin.eventId]),true);
    const pendingReviewList = await listSportsbookResultCorrectionReviews({ limit: 20 });
    assert.ok(pendingReviewList.reviews.some(row => row.id === winTicket));
    const sameOutcomeAcknowledgement = await acknowledgeSportsbookResultCorrection({
      ticketId: winTicket, actorId: memberId,
      note: "Skor provider berubah tetapi hasil HOME dan nilai payout tetap sama setelah dihitung ulang.",
      evidenceReference: "soccer-v4:correction:" + win.eventId
    });
    assert.equal(sameOutcomeAcknowledgement.status, "WON");
    const acknowledgedState = await pool.query(
      "SELECT review_required,reviewed_by,reviewed_result_snapshot FROM sportsbook_v2_tickets WHERE id=$1",
      [winTicket]
    );
    assert.equal(acknowledgedState.rows[0].review_required, false);
    assert.equal(acknowledgedState.rows[0].reviewed_by, memberId);
    assert.equal(Array.isArray(acknowledgedState.rows[0].reviewed_result_snapshot), true);
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[win.eventId]),true);

    const unverifiedPostSettlementRevision = await persistSoccerResultRevisions([{
      eventId:win.eventId,source:"sportradar-soccer-v4",status:"closed",
      homeScore:3,awayScore:1,scorePeriod:"NORMAL_TIME",verified:false,
      validationRequired:true,validationReason:"normal_time_score_unavailable",
      payload:{sport_event_status:{status:"closed",match_status:"ended",home_normaltime_score:3,away_normaltime_score:1},
        soccer_v4:{score_period:"NORMAL_TIME",validation_required:true}}
    }]);
    assert.equal(unverifiedPostSettlementRevision.correctionReviewsFlagged,1);
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId:winTicket,actorId:memberId,
        note:"Koreksi belum terverifikasi sehingga pengakuan Owner harus tetap ditahan.",
        evidenceReference:"soccer-v4:unverified-correction:" + win.eventId
      }),
      error => error.code === "SPORTSBOOK_REVIEW_RESULT_SNAPSHOT_INCOMPLETE"
    );
    await assert.rejects(
      assertNoPendingSportsbookEventReview(pool,[win.eventId]),
      error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"
    );
    await persistSoccerResultRevisions([{
      eventId:win.eventId,source:"sportradar-soccer-v4",status:"closed",
      homeScore:3,awayScore:1,scorePeriod:"NORMAL_TIME",verified:true,
      payload:{sport_event_status:{status:"closed",match_status:"ended",home_normaltime_score:3,away_normaltime_score:1},
        soccer_v4:{score_period:"NORMAL_TIME"}}
    }]);
    const verifiedCorrectionAcknowledgement = await acknowledgeSportsbookResultCorrection({
      ticketId:winTicket,actorId:memberId,
      note:"Provider mengonfirmasi ulang skor dan status tiket serta payout tetap sama.",
      evidenceReference:"soccer-v4:verified-correction:" + win.eventId
    });
    assert.equal(verifiedCorrectionAcknowledgement.status,"WON");
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[win.eventId]),true);

    const changedOutcomeCorrection = await persistSoccerResultRevisions([{
      eventId: loss.eventId,
      source: "sportradar-soccer-v4",
      status: "closed",
      homeScore: 2,
      awayScore: 1,
      scorePeriod: "NORMAL_TIME",
      verified: true,
      payload: {
        sport_event_status: {
          status: "closed", match_status: "ended",
          home_normaltime_score: 2, away_normaltime_score: 1
        }
      }
    }]);
    assert.equal(changedOutcomeCorrection.correctionReviewsFlagged, 1);
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: lossTicket, actorId: memberId,
        note: "Koreksi hasil mengubah status kalah menjadi menang dan mengubah payout.",
        evidenceReference: "soccer-v4:financial-correction:" + loss.eventId
      }),
      error => error?.code === "SPORTSBOOK_REVIEW_FINANCIAL_RECONCILIATION_REQUIRED"
    );
    const financialReviewState = await pool.query(
      "SELECT status,review_required,settlement_ledger_transaction_id FROM sportsbook_v2_tickets WHERE id=$1",
      [lossTicket]
    );
    assert.equal(financialReviewState.rows[0].status, "LOST");
    assert.equal(financialReviewState.rows[0].review_required, true);
    assert.ok(financialReviewState.rows[0].settlement_ledger_transaction_id);

    const states = await pool.query(
      "SELECT id,status FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[]) ORDER BY invoice",
      [[winTicket, lossTicket, drawTicket, voidTicket, parlayTicket]]
    );
    assert.deepEqual(new Set(states.rows.map(row => row.status)), new Set(["WON", "LOST", "VOID"]));
    const drawSettlement = await pool.query(
      `SELECT t.status,l.outcome_code,l.result_status
       FROM sportsbook_v2_tickets t
       JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
       WHERE t.id=$1`,
      [drawTicket]
    );
    assert.equal(drawSettlement.rows[0].status,"WON");
    assert.equal(drawSettlement.rows[0].outcome_code,"DRAW");
    assert.equal(drawSettlement.rows[0].result_status,"WON");
    const parlayLegs = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1 ORDER BY leg_no",
      [parlayTicket]
    );
    assert.deepEqual(parlayLegs.rows.map(row => row.result_status), ["WON", "VOID"]);
    const beforeDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    // Quarter-line outcomes must settle through real PostgreSQL ledger transactions.
    const ahHalfLostEvent = await addEvent("ah-half-lost", { home: 1, away: 1, marketId: "sr:market:16" });
    const ahHalfWonEvent = await addEvent("ah-half-won", { home: 1, away: 1, marketId: "sr:market:16" });
    const totalsHalfWonEvent = await addEvent("totals-half-won", { home: 1, away: 1, marketId: "sr:market:18" });
    const halftimeWinEvent = await addEvent("ht-win", { home: 1, away: 2, marketId: "sr:market:60" });
    const ahHalfLostTicket = await addTicket("ah-half-lost", [{
      ...ahHalfLostEvent, marketId: "sr:market:16", marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY", outcome: "HOME_HANDICAP",
      lineValue: "-0.25", odds: "2.000000", result: ahHalfLostEvent
    }], { stake: 1000, potential: 2000 });
    const ahHalfWonTicket = await addTicket("ah-half-won", [{
      ...ahHalfWonEvent, marketId: "sr:market:16", marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY", outcome: "AWAY_HANDICAP",
      lineValue: "0.25", odds: "2.000000", result: ahHalfWonEvent
    }], { stake: 1000, potential: 2000 });
    const totalsHalfWonTicket = await addTicket("totals-half-won", [{
      ...totalsHalfWonEvent, marketId: "sr:market:18", marketCode: "SOCCER_TOTALS_2WAY",
      settlementRule: "SOCCER_TOTALS_2WAY", outcome: "UNDER",
      lineValue: "2.25", odds: "2.000000", result: totalsHalfWonEvent
    }], { stake: 1000, potential: 2000 });
    const halftimeWinTicket = await addTicket("ht-win", [{
      ...halftimeWinEvent, marketId: "sr:market:60", periodCode: "HT",
      outcome: "HOME", odds: "2.000000",
      result: {
        ...halftimeWinEvent,
        periodScores: [
          { type: "regular_period", number: 1, home_score: 1, away_score: 0 },
          { type: "regular_period", number: 2, home_score: 0, away_score: 2 }
        ]
      }
    }], { stake: 1000, potential: 2000 });
    const unmappedEvent = await addEvent("unmapped-market", {
      home: 2, away: 1, marketId: "sr:market:999"
    });
    const unmappedTicket = await addTicket("unmapped-market", [{
      ...unmappedEvent, marketId: "sr:market:999", marketCode: "UNSUPPORTED_MARKET",
      settlementRule: "UNSUPPORTED_MARKET", outcome: "HOME",
      odds: "2.000000", result: unmappedEvent
    }], { stake: 1000, potential: 2000 });

    const halfSummary = await settleWithCheckpoint();
    assert.equal(halfSummary.settled, 4, JSON.stringify(halfSummary));
    assert.equal(halfSummary.lost, 1);
    assert.equal(halfSummary.won, 3);
    const halfStates = await pool.query(
      "SELECT id,status FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const halfStatusById = new Map(halfStates.rows.map(row => [row.id, row.status]));
    assert.equal(halfStatusById.get(ahHalfLostTicket), "LOST");
    assert.equal(halfStatusById.get(ahHalfWonTicket), "WON");
    assert.equal(halfStatusById.get(totalsHalfWonTicket), "WON");
    assert.equal(halfStatusById.get(halftimeWinTicket), "WON");
    const unmappedState = await pool.query(
      "SELECT status FROM sportsbook_v2_tickets WHERE id=$1",
      [unmappedTicket]
    );
    assert.equal(unmappedState.rows[0].status, "OPEN");
    const autoTerminalStates = await pool.query(
      "SELECT id,status,review_required,review_reason FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[])",
      [[abandonedTicket, postponedTicket, mixedReviewTicket, unverifiedTicket]]
    );
    const autoStatusById = new Map(autoTerminalStates.rows.map(row => [row.id, row]));
    assert.equal(autoStatusById.get(abandonedTicket).status, "OPEN");
    assert.equal(autoStatusById.get(postponedTicket).status, "OPEN");
    assert.equal(autoStatusById.get(unverifiedTicket).status, "OPEN");
    assert.equal(autoStatusById.get(abandonedTicket).review_required, true);
    assert.equal(autoStatusById.get(postponedTicket).review_required, true);
    assert.equal(autoStatusById.get(unverifiedTicket).review_required, false);
    assert.equal(autoStatusById.get(abandonedTicket).review_reason, "PROVIDER_EVENT_ABANDONED");
    assert.equal(autoStatusById.get(postponedTicket).review_reason, "PROVIDER_EVENT_POSTPONED");
    assert.equal(autoStatusById.get(mixedReviewTicket).status, "OPEN");
    assert.equal(autoStatusById.get(mixedReviewTicket).review_required, true);
    await assert.rejects(
      ownerVoidRefundPostponedSportsbookTicket({
        ticketId:mixedReviewTicket,actorId:memberId,
        reason:"Tidak semua leg tiket memiliki hasil postponed atau abandoned terverifikasi.",
        evidenceReference:"soccer-v4:mixed-review:" + mixedHealthyEvent.eventId,
        confirmFullTicketVoid:true
      }),
      error => error.code === "SPORTSBOOK_MANUAL_VOID_RESULT_SNAPSHOT_INCOMPLETE"
    );
    const abandonedRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: abandonedTicket, actorId: memberId,
      reason: "Provider mengonfirmasi pertandingan abandoned dan seluruh leg tiket tetap pending.",
      evidenceReference: "soccer-v4:abandoned:" + abandonedEvent.eventId,
      confirmFullTicketVoid: true
    });
    const postponedRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: postponedTicket, actorId: memberId,
      reason: "Provider mengonfirmasi pertandingan postponed dan seluruh leg tiket tetap pending.",
      evidenceReference: "soccer-v4:postponed:" + postponedEvent.eventId,
      confirmFullTicketVoid: true
    });
    assert.equal(abandonedRefund.status, "VOID");
    assert.equal(postponedRefund.status, "VOID");
    assert.equal(Number(abandonedRefund.refundAmount), 1000);
    assert.equal(Number(postponedRefund.refundAmount), 1000);
    const voidReviewStates = await pool.query(
      "SELECT id,status,review_required,reviewed_by,reviewed_at FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[])",
      [[abandonedTicket, postponedTicket]]
    );
    assert.ok(voidReviewStates.rows.every(row =>
      row.status === "VOID" && row.review_required === false &&
      row.reviewed_by === memberId && row.reviewed_at
    ));
    const manualRefundKeys = [
      `sportsbook:manual-void-refund:${abandonedTicket}:v1`,
      `sportsbook:manual-void-reserve-release:${abandonedTicket}:v1`,
      `sportsbook:manual-void-refund:${postponedTicket}:v1`,
      `sportsbook:manual-void-reserve-release:${postponedTicket}:v1`
    ];
    const manualRefundLedger = await pool.query(
      "SELECT idempotency_key,COUNT(*)::int AS count FROM ledger_transactions WHERE idempotency_key=ANY($1::text[]) GROUP BY idempotency_key",
      [manualRefundKeys]
    );
    assert.equal(manualRefundLedger.rows.length,manualRefundKeys.length);
    assert.ok(manualRefundLedger.rows.every(row => row.count === 1));
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[abandonedEvent.eventId]),true);
    assert.equal(await assertNoPendingSportsbookEventReview(pool,[postponedEvent.eventId]),true);
    await assert.rejects(
      assertNoPendingSportsbookEventReview(pool,[mixedAbandonedEvent.eventId]),
      error => error.code === "SPORTSBOOK_EVENT_RESULT_REVIEW_PENDING"
    );
    const postReviewLedger = await verifyLedger(pool);
    assert.equal(postReviewLedger.balanced, true, JSON.stringify(postReviewLedger));

    const halfLegs = await pool.query(
      "SELECT ticket_id,result_status,result_payload->>'lineValue' AS line_value,result_payload->>'periodCode' AS period_code,result_payload->>'settlementHomeScore' AS settlement_home_score FROM sportsbook_v2_ticket_legs WHERE ticket_id=ANY($1::uuid[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const halfLegStatus = new Map(halfLegs.rows.map(row => [row.ticket_id, row]));
    assert.equal(halfLegStatus.get(ahHalfLostTicket).result_status, "HALF_LOST");
    assert.equal(halfLegStatus.get(ahHalfLostTicket).line_value, "-0.25");
    assert.equal(halfLegStatus.get(ahHalfWonTicket).result_status, "HALF_WON");
    assert.equal(halfLegStatus.get(ahHalfWonTicket).line_value, "0.25");
    assert.equal(halfLegStatus.get(totalsHalfWonTicket).result_status, "HALF_WON");
    assert.equal(halfLegStatus.get(totalsHalfWonTicket).line_value, "2.25");
    assert.equal(halfLegStatus.get(halftimeWinTicket).result_status, "WON");
    assert.equal(halfLegStatus.get(halftimeWinTicket).period_code, "HT");
    assert.equal(halfLegStatus.get(halftimeWinTicket).settlement_home_score, "1");
    const halfPayouts = await pool.query(
      "SELECT t.id,COALESCE(SUM(e.amount_signed) FILTER (WHERE a.owner_user_id=$2),0)::bigint AS member_delta FROM sportsbook_v2_tickets t JOIN ledger_transactions lt ON lt.id=t.settlement_ledger_transaction_id JOIN ledger_entries e ON e.transaction_id=lt.id JOIN ledger_accounts a ON a.id=e.account_id WHERE t.id=ANY($1::uuid[]) GROUP BY t.id",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket], memberId]
    );
    const actualPrimaryDeltas = new Map(halfPayouts.rows.map(row => [row.id, Number(row.member_delta)]));
    assert.equal(actualPrimaryDeltas.get(ahHalfLostTicket), 500);
    assert.equal(actualPrimaryDeltas.get(ahHalfWonTicket), 1500);
    assert.equal(actualPrimaryDeltas.get(totalsHalfWonTicket), 1500);
    assert.equal(actualPrimaryDeltas.get(halftimeWinTicket), 2000);
    const ledgerCheck = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    // HALF_LOST creates member-return + clearing-loss + reserve-release;
    // each HALF_WON creates member-return + reserve-release; full HT win pays once.
    assert.equal(ledgerCheck.rows[0].count, 8);
    const perTicketLedger = await pool.query(
      "SELECT reference_id,COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[]) GROUP BY reference_id",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const perTicketCounts = new Map(perTicketLedger.rows.map(row => [row.reference_id, Number(row.count)]));
    assert.equal(perTicketCounts.get(ahHalfLostTicket), 3);
    assert.equal(perTicketCounts.get(ahHalfWonTicket), 2);
    assert.equal(perTicketCounts.get(totalsHalfWonTicket), 2);
    assert.equal(perTicketCounts.get(halftimeWinTicket), 1);
    const second = await settleWithCheckpoint();
    const afterDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    assert.equal(second.settled, 0);
    assert.equal(afterDuplicate.rows[0].count, beforeDuplicate.rows[0].count);

    // Final Soccer v4 result closes the GASTERUS-priced ticket through the same
    // atomic settlement worker path used in production.
    const internalResult = await persistSoccerResultRevisions([{
      eventId:internalEventId,
      source:"sportradar-soccer-v4",
      status:"closed",
      homeScore:2,
      awayScore:1,
      verified:true,
      providerGeneratedAt:new Date(Date.now()+1_000).toISOString(),
      scorePeriod:"NORMAL_TIME",
      payload:{
        sport_event:{id:internalEventId},
        sport_event_status:{status:"closed",match_status:"ended",home_score:2,away_score:1}
      }
    }]);
    assert.equal(internalResult.verified,1);
    const balanceBeforeInternalSettlement = await internalMemberBalance();
    const systemBalancesBeforeSettlement = await pool.query(
      "SELECT account_code,current_balance FROM ledger_accounts WHERE account_code=ANY($1::text[]) ORDER BY account_code",
      [[SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,SYSTEM_ACCOUNTS.CLEARING]]
    );
    const exposureBeforeSettlement = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );

    // Force a failure after ledger postings, at the exposure-release write.
    // PostgreSQL must roll back every ledger, exposure and ticket mutation in the batch.
    const failFunction = `sportsbook_test_fail_settlement_${suffix}`;
    const failTrigger = `sbt_fail_${suffix}`;
    await pool.query(`
      CREATE FUNCTION ${failFunction}() RETURNS trigger LANGUAGE plpgsql AS $function$
      BEGIN
        IF NEW.ticket_id='${internalAccepted.id}' THEN
          RAISE EXCEPTION 'forced atomic settlement rollback test';
        END IF;
        RETURN NEW;
      END $function$;
    `);
    await pool.query(`CREATE TRIGGER ${failTrigger} BEFORE INSERT ON sportsbook_internal_exposure_movements
      FOR EACH ROW EXECUTE FUNCTION ${failFunction}()`);
    try {
      await assert.rejects(
        settleReadySportsbookTickets({limit:50,actorId}),
        error => String(error?.message||"").includes("forced atomic settlement rollback test")
      );
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${failTrigger} ON sportsbook_internal_exposure_movements`);
      await pool.query(`DROP FUNCTION IF EXISTS ${failFunction}()`);
    }
    const afterAtomicFailure = await pool.query(
      "SELECT status,settled_at,settlement_ledger_transaction_id FROM sportsbook_v2_tickets WHERE id=$1",
      [internalAccepted.id]
    );
    assert.equal(afterAtomicFailure.rows[0].status,"OPEN");
    assert.equal(afterAtomicFailure.rows[0].settled_at,null);
    assert.equal(afterAtomicFailure.rows[0].settlement_ledger_transaction_id,null);
    assert.equal(await internalMemberBalance(),balanceBeforeInternalSettlement);
    const ledgerAfterAtomicFailure = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=$1",
      [internalAccepted.id]
    );
    assert.equal(ledgerAfterAtomicFailure.rows[0].count,0);
    const exposureAfterAtomicFailure = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );
    assert.deepEqual(exposureAfterAtomicFailure.rows[0],exposureBeforeSettlement.rows[0]);
    const systemBalancesAfterFailure = await pool.query(
      "SELECT account_code,current_balance FROM ledger_accounts WHERE account_code=ANY($1::text[]) ORDER BY account_code",
      [[SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,SYSTEM_ACCOUNTS.CLEARING]]
    );
    assert.deepEqual(systemBalancesAfterFailure.rows,systemBalancesBeforeSettlement.rows);
    const ledgerAfterFailureCheck = await verifyLedger(pool);
    assert.equal(ledgerAfterFailureCheck.balanced,true,JSON.stringify(ledgerAfterFailureCheck));

    const internalSettlement = await settleWithCheckpoint();
    assert.equal(internalSettlement.settled,1,JSON.stringify(internalSettlement));
    const settledInternal = await pool.query(
      `SELECT t.status,t.settled_at,r.payout_amount
       FROM sportsbook_v2_tickets t
       JOIN LATERAL (
         SELECT payout_amount FROM sportsbook_v2_settlement_revisions
         WHERE ticket_id=t.id ORDER BY revision_no DESC LIMIT 1
       ) r ON TRUE
       WHERE t.id=$1`,
      [internalAccepted.id]
    );
    assert.equal(settledInternal.rows[0].status,"WON");
    assert.equal(Number(settledInternal.rows[0].payout_amount),expectedInternalPayout);
    assert.ok(settledInternal.rows[0].settled_at);
    const internalExposureAfterSettlement = await pool.query(
      `SELECT stake_total,gross_liability FROM sportsbook_internal_exposure
       WHERE market_id=$1 AND selection_id=$2`,
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );
    assert.equal(Number(internalExposureAfterSettlement.rows[0].stake_total),0);
    assert.equal(Number(internalExposureAfterSettlement.rows[0].gross_liability),0);
    const internalExposureMovement = await pool.query(
      `SELECT COUNT(*)::int AS count FROM sportsbook_internal_exposure_movements
       WHERE ticket_id=$1 AND ticket_leg_id=(SELECT id FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1)`,
      [internalAccepted.id]
    );
    assert.equal(internalExposureMovement.rows[0].count,1);
    const memberAfterInternalPayout = await internalMemberBalance();
    assert.equal(memberAfterInternalPayout,balanceBeforeInternalSettlement+expectedInternalPayout);
    const settlementCount = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=$1",
      [internalAccepted.id]
    );
    assert.equal(settlementCount.rows[0].count,1);
    const internalSettlementReplay = await settleWithCheckpoint();
    assert.equal(internalSettlementReplay.settled,0);
    const settlementCountAfterReplay = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=$1",
      [internalAccepted.id]
    );
    assert.equal(settlementCountAfterReplay.rows[0].count,1);

    // A changed provider result requires an append-only contra-entry and reopening.
    const correctedToLoss = await persistSoccerResultRevisions([{
      eventId:internalEventId,source:"sportradar-soccer-v4",status:"closed",
      homeScore:0,awayScore:2,verified:true,
      providerGeneratedAt:new Date(Date.now()+2_000).toISOString(),
      scorePeriod:"NORMAL_TIME",
      payload:{sport_event:{id:internalEventId},sport_event_status:{
        status:"closed",match_status:"ended",home_score:0,away_score:2
      }}
    }]);
    assert.equal(correctedToLoss.verified,1);
    await settleWithCheckpoint();
    const pendingCorrection = await pool.query(
      "SELECT status,review_required FROM sportsbook_v2_tickets WHERE id=$1",
      [internalAccepted.id]
    );
    assert.equal(pendingCorrection.rows[0].status,"WON");
    assert.equal(pendingCorrection.rows[0].review_required,true);
    const originalLedgerRowsBeforeReversal = await pool.query(
      `SELECT t.id,t.transaction_type,t.reference_type,t.reference_id,e.id AS entry_id,
              e.account_id,e.amount_signed,e.balance_before,e.balance_after
       FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id=t.id
       WHERE t.reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND t.reference_id=$1
       ORDER BY t.id,e.id`,
      [internalAccepted.id]
    );
    assert.ok(originalLedgerRowsBeforeReversal.rowCount>0);
    const openReversal = await reverseSportsbookSettlement({
      ticketId:internalAccepted.id,actorId,targetState:"OPEN",
      confirmSettlementReversal:true,
      reason:"Provider result changed after settlement and requires a full audited financial correction.",
      evidenceReference:"ci-result-revision-open"
    });
    assert.equal(openReversal.status,"OPEN");
    assert.equal(openReversal.targetState,"OPEN");
    await assert.rejects(
      reverseSportsbookSettlement({
        ticketId:internalAccepted.id,actorId,targetState:"OPEN",
        confirmSettlementReversal:true,
        reason:"Duplicate replay must not post a second contra-entry for the same settlement.",
        evidenceReference:"ci-result-revision-open-replay"
      }),
      error => error?.code==="SPORTSBOOK_REVERSAL_NOT_ELIGIBLE"
    );
    const contraCountAfterReplay = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE transaction_type='SPORTSBOOK_SETTLEMENT_CONTRA_ENTRY' AND reference_type='SPORTSBOOK_SETTLEMENT_REVERSAL' AND reference_id LIKE $1",
      [internalAccepted.id+":%"]
    );
    assert.equal(contraCountAfterReplay.rows[0].count,1);
    assert.equal(await internalMemberBalance(),balanceBeforeInternalSettlement);
    const systemsAfterOpenReversal = await pool.query(
      "SELECT account_code,current_balance FROM ledger_accounts WHERE account_code=ANY($1::text[]) ORDER BY account_code",
      [[SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,SYSTEM_ACCOUNTS.CLEARING]]
    );
    assert.deepEqual(systemsAfterOpenReversal.rows,systemBalancesBeforeSettlement.rows);
    const restoredExposure = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );
    assert.deepEqual(restoredExposure.rows[0],exposureBeforeSettlement.rows[0]);
    const reinstatementCount = await pool.query(
      "SELECT COUNT(*)::int AS count FROM sportsbook_internal_exposure_reinstatements WHERE ticket_id=$1",
      [internalAccepted.id]
    );
    assert.equal(reinstatementCount.rows[0].count,1);
    const contraCount = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE transaction_type='SPORTSBOOK_SETTLEMENT_CONTRA_ENTRY' AND reference_type='SPORTSBOOK_SETTLEMENT_REVERSAL' AND reference_id LIKE $1",
      [internalAccepted.id+":%"]
    );
    assert.equal(contraCount.rows[0].count,1);
    const originalLedgerRowsAfterReversal = await pool.query(
      `SELECT t.id,t.transaction_type,t.reference_type,t.reference_id,e.id AS entry_id,
              e.account_id,e.amount_signed,e.balance_before,e.balance_after
       FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id=t.id
       WHERE t.reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND t.reference_id=$1
       ORDER BY t.id,e.id`,
      [internalAccepted.id]
    );
    assert.deepEqual(originalLedgerRowsAfterReversal.rows,originalLedgerRowsBeforeReversal.rows,
      "Contra-entry reversal must preserve every original settlement transaction and ledger entry.");


    // Re-settle the reopened ticket against the corrected result.
    const resettled = await settleWithCheckpoint();
    assert.equal(resettled.settled,1,JSON.stringify(resettled));
    const correctedTicket = await pool.query(
      "SELECT status,review_required FROM sportsbook_v2_tickets WHERE id=$1",
      [internalAccepted.id]
    );
    assert.equal(correctedTicket.rows[0].status,"LOST");
    assert.equal(correctedTicket.rows[0].review_required,false);
    const secondCorrection = await persistSoccerResultRevisions([{
      eventId:internalEventId,source:"sportradar-soccer-v4",status:"closed",
      homeScore:1,awayScore:0,verified:true,
      providerGeneratedAt:new Date(Date.now()+3_000).toISOString(),
      scorePeriod:"NORMAL_TIME",
      payload:{sport_event:{id:internalEventId},sport_event_status:{
        status:"closed",match_status:"ended",home_score:1,away_score:0
      }}
    }]);
    assert.equal(secondCorrection.verified,1);
    await settleWithCheckpoint();
    const pendingVoidCorrection = await pool.query(
      "SELECT review_required FROM sportsbook_v2_tickets WHERE id=$1",
      [internalAccepted.id]
    );
    assert.equal(pendingVoidCorrection.rows[0].review_required,true);
    const voidReversal = await reverseSportsbookSettlement({
      ticketId:internalAccepted.id,actorId,targetState:"VOID",
      confirmSettlementReversal:true,
      reason:"Owner confirms void after the second provider result correction and incident review.",
      evidenceReference:"ci-result-revision-void"
    });
    assert.equal(voidReversal.status,"VOID");
    assert.equal(voidReversal.targetState,"VOID");
    const finalBalanceDiagnostics = await pool.query(`
      SELECT a.id AS account_id,a.current_balance,
             t.id AS transaction_id,t.transaction_type,t.reference_type,t.reference_id,
             t.idempotency_key,t.metadata,e.amount_signed,e.balance_before,e.balance_after
      FROM ledger_accounts a
      LEFT JOIN ledger_entries e ON e.account_id=a.id
      LEFT JOIN ledger_transactions t ON t.id=e.transaction_id
      WHERE a.owner_user_id=$1
      ORDER BY t.created_at,e.id
    `,[internalMemberId]);
    const finalRevisionDiagnostics = await pool.query(`
      SELECT revision_no,previous_status,new_status,payout_amount,ledger_transaction_id,
             metadata->'ledgerTransactionIds' AS ledger_transaction_ids,
             metadata->'contraEntryTransactionIds' AS contra_entry_transaction_ids,
             metadata->>'reversedSettlementRevisionId' AS reversed_revision_id
      FROM sportsbook_v2_settlement_revisions
      WHERE ticket_id=$1 ORDER BY revision_no
    `,[internalAccepted.id]);
    console.error("SPORTSBOOK_SETTLEMENT_FINAL_BALANCE_DIAGNOSTICS",JSON.stringify({
      memberAccountLedger:finalBalanceDiagnostics.rows,
      settlementRevisions:finalRevisionDiagnostics.rows
    }));
    assert.equal(await internalMemberBalance(),10_000);
    const finalInternalExposure = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [internalMarket.marketId,homeSelection.internalSelectionId]
    );
    assert.equal(Number(finalInternalExposure.rows[0].stake_total),0);
    assert.equal(Number(finalInternalExposure.rows[0].gross_liability),0);
    const finalReversalLedger = await verifyLedger(pool);
    assert.equal(finalReversalLedger.balanced,true,JSON.stringify(finalReversalLedger));

    // Inject a database failure after the settlement ledger transaction and
    // ledger entries have started writing. The worker's enclosing tx() must
    // roll back ticket state, exposure, balances, transaction and entries together.
    const atomicMarket = await createInternalSportsbookMarket({
      actorId:memberId,
      input:{
        providerEventId:internalEventId,marketCode:"SOCCER_1X2_3WAY",
        periodCode:"FT",marginBps:500,expirySeconds:900,
        selections:[
          {selectionCode:"HOME",fairProbability:0.52},
          {selectionCode:"DRAW",fairProbability:0.24},
          {selectionCode:"AWAY",fairProbability:0.24}
        ]
      }
    });
    const atomicHome = atomicMarket.selections.find(item=>item.key==="HOME");
    const atomicTicket = await createInternalSportsbookTicket(
      internalSession,
      {
        stake:10_000,
        idempotencyKey:`sportsbook-internal:${suffix}:atomic-rollback`,
        legs:[{
          providerEventId:internalEventId,
          internalMarketId:atomicMarket.marketId,
          internalSelectionId:atomicHome.internalSelectionId,
          expectedOdds:atomicHome.oddsDecimal
        }]
      },
      {redis:internalReadinessRedis,env:internalEnv,ip:"127.0.0.1"}
    );
    fixtureTickets.push(atomicTicket.id);
    const atomicExposureBefore = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [atomicMarket.marketId,atomicHome.internalSelectionId]
    );
    const atomicAccountsBefore = await pool.query(
      "SELECT account_code,current_balance FROM ledger_accounts WHERE account_code=ANY($1::text[]) OR owner_user_id=$2 ORDER BY account_code NULLS FIRST",
      [[SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,SYSTEM_ACCOUNTS.CLEARING],memberId]
    );
    const atomicLedgerBefore = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=$1",
      [atomicTicket.id]
    );
    const atomicFailFunction = `test_fail_settlement_${suffix}`;
    const atomicFailTrigger = `test_fail_settlement_entries_${suffix}`;
    await pool.query(`
      CREATE FUNCTION public.${atomicFailFunction}() RETURNS trigger
      LANGUAGE plpgsql AS $function$
      DECLARE tx_type text; tx_reference_type text; tx_reference text;
      BEGIN
        SELECT transaction_type,reference_type,reference_id
        INTO tx_type,tx_reference_type,tx_reference
        FROM ledger_transactions WHERE id=NEW.transaction_id;
        IF tx_type='SPORTSBOOK_BET_PAYOUT'
          AND tx_reference_type='SPORTSBOOK_TICKET_SETTLEMENT'
          AND tx_reference='${atomicTicket.id}' THEN
          RAISE EXCEPTION 'injected settlement ledger failure after first ledger write'
            USING ERRCODE='P0001';
        END IF;
        RETURN NEW;
      END;
      $function$
    `);
    await pool.query(`
      CREATE TRIGGER ${atomicFailTrigger}
      AFTER INSERT ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION public.${atomicFailFunction}()
    `);
    try {
      await assert.rejects(
        settleReadySportsbookTickets({limit:50,actorId}),
        /injected settlement ledger failure/
      );
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${atomicFailTrigger} ON ledger_entries`).catch(()=>{});
      await pool.query(`DROP FUNCTION IF EXISTS public.${atomicFailFunction}()`).catch(()=>{});
    }
    const atomicTicketAfter = await pool.query(
      "SELECT status,settled_at,settlement_ledger_transaction_id FROM sportsbook_v2_tickets WHERE id=$1",
      [atomicTicket.id]
    );
    const atomicLegAfter = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1",
      [atomicTicket.id]
    );
    const atomicExposureAfter = await pool.query(
      "SELECT stake_total,gross_liability FROM sportsbook_internal_exposure WHERE market_id=$1 AND selection_id=$2",
      [atomicMarket.marketId,atomicHome.internalSelectionId]
    );
    const atomicAccountsAfter = await pool.query(
      "SELECT account_code,current_balance FROM ledger_accounts WHERE account_code=ANY($1::text[]) OR owner_user_id=$2 ORDER BY account_code NULLS FIRST",
      [[SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,SYSTEM_ACCOUNTS.CLEARING],memberId]
    );
    const atomicLedgerAfter = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=$1",
      [atomicTicket.id]
    );
    const atomicRevisionsAfter = await pool.query(
      "SELECT COUNT(*)::int AS count FROM sportsbook_v2_settlement_revisions WHERE ticket_id=$1",
      [atomicTicket.id]
    );
    assert.equal(atomicTicketAfter.rows[0].status,"OPEN");
    assert.equal(atomicTicketAfter.rows[0].settled_at,null);
    assert.equal(atomicTicketAfter.rows[0].settlement_ledger_transaction_id,null);
    assert.equal(atomicLegAfter.rows[0].result_status,"PENDING");
    assert.deepEqual(atomicExposureAfter.rows[0],atomicExposureBefore.rows[0]);
    assert.deepEqual(atomicAccountsAfter.rows,atomicAccountsBefore.rows);
    assert.equal(atomicLedgerAfter.rows[0].count,atomicLedgerBefore.rows[0].count);
    assert.equal(atomicRevisionsAfter.rows[0].count,0);

    // Remove the injected failure and prove the exact same ticket can settle normally.
    const atomicRetry = await settleWithCheckpoint();
    assert.equal(atomicRetry.settled,1,JSON.stringify(atomicRetry));
    const atomicSettled = await pool.query(
      "SELECT status,settlement_ledger_transaction_id FROM sportsbook_v2_tickets WHERE id=$1",
      [atomicTicket.id]
    );
    assert.equal(atomicSettled.rows[0].status,"WON");
    assert.ok(atomicSettled.rows[0].settlement_ledger_transaction_id);
    const atomicFinalLedger = await verifyLedger(pool);
    assert.equal(atomicFinalLedger.balanced,true,JSON.stringify(atomicFinalLedger));

    const finalVerifiedLedger = await verifyLedger(pool);
    assert.equal(finalVerifiedLedger.balanced,true,JSON.stringify(finalVerifiedLedger));

    const truncateTriggers=await pool.query(
      "SELECT c.relname AS table_name,t.tgname AS trigger_name "+
      "FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid "+
      "JOIN pg_namespace n ON n.oid=c.relnamespace "+
      "WHERE n.nspname='public' AND t.tgname IN "+
      "('ledger_entries_no_truncate','ledger_transactions_no_truncate') "+
      "ORDER BY c.relname"
    );
    assert.deepEqual(truncateTriggers.rows,[
      {table_name:"ledger_entries",trigger_name:"ledger_entries_no_truncate"},
      {table_name:"ledger_transactions",trigger_name:"ledger_transactions_no_truncate"}
    ]);

    await assert.rejects(
      pool.query("TRUNCATE TABLE public.ledger_entries"),
      error => /ledger history is append-only/.test(error?.message||"")
    );

    const ledgerClient=await pool.connect();
    try {
      await ledgerClient.query("BEGIN");
      await ledgerClient.query(
        "ALTER TABLE public.ledger_entries DISABLE TRIGGER ledger_entries_no_truncate"
      );
      await assert.rejects(
        ledgerClient.query("TRUNCATE TABLE public.ledger_transactions CASCADE"),
        error => /ledger history is append-only/.test(error?.message||"")
      );
    } finally {
      try { await ledgerClient.query("ROLLBACK"); }
      finally { ledgerClient.release(); }
    }
    const serviceRole=await pool.query("SELECT 1 FROM pg_roles WHERE rolname='service_role'");
    if(serviceRole.rowCount){
      const privileges=await pool.query(
        "SELECT "+
        "has_table_privilege('service_role','public.ledger_entries','UPDATE') AS entries_update,"+
        "has_table_privilege('service_role','public.ledger_entries','DELETE') AS entries_delete,"+
        "has_table_privilege('service_role','public.ledger_entries','TRUNCATE') AS entries_truncate,"+
        "has_table_privilege('service_role','public.ledger_transactions','UPDATE') AS transactions_update,"+
        "has_table_privilege('service_role','public.ledger_transactions','DELETE') AS transactions_delete,"+
        "has_table_privilege('service_role','public.ledger_transactions','TRUNCATE') AS transactions_truncate"
      );
      assert.deepEqual(privileges.rows[0],{
        entries_update:false,entries_delete:false,entries_truncate:false,
        transactions_update:false,transactions_delete:false,transactions_truncate:false
      });
    }
  } finally {
    // The CI database is disposable. Keep its append-only audit and ledger evidence intact.
    const poolStateBeforeClose = {
      totalCount:pool.totalCount,idleCount:pool.idleCount,waitingCount:pool.waitingCount
    };
    console.error("SPORTSBOOK_SETTLEMENT_POOL_CLOSE_START",JSON.stringify(poolStateBeforeClose));
    const poolCloseStartedAt = Date.now();
    await closeDatabase();
    console.error("SPORTSBOOK_SETTLEMENT_POOL_CLOSE_COMPLETE",JSON.stringify({
      elapsedMs:Date.now()-poolCloseStartedAt,
      activeResources:process.getActiveResourcesInfo()
    }));
  }
});