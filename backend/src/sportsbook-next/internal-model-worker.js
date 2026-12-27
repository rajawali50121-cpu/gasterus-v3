import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, query, tx } from "../db.js";
import { logger } from "../logger.js";
import { createInternalSportsbookMarket, readInternalSportsbookSnapshot } from "./internal-market-service.js";
import { publishSportsbookEvent } from "./odds-publisher.js";
import { calculateSoccerFairMarkets, selectMainSoccerMarkets, updateEloRatings, shouldPublishInternalSoccerMarket, isInternalMarketSettlementEnabled } from "./internal-soccer-model.js";
import { recoverInternalModelStatus, writeInternalModelHeartbeat } from "./internal-model-heartbeat.js";
import { mapWithConcurrency } from "./bounded-map.js";
import { closeWorkerResources } from "./worker-shutdown.js";
import { selectFixtureBatchPage } from "./internal-model-fixture-batch.js";
import { suspendExpiredOrStaleModelMarkets, suspendStaleModelMarkets } from "./market-cleanup.js";
import { parseInternalModelTeamPair } from "./internal-model-replay.js";
import { evaluateMarketPublicationGate } from "./market-publication-gate.js";
import { loadRegularV1Baseline } from "./baseline-pricing.js";
import { createRedisLease } from "./worker-lease.js";

const LOCK_KEY="sportsbook:internal-model:lock:v4";
const STATUS_KEY="sportsbook:internal-model:status:v1";
const HEARTBEAT_KEY="sportsbook:internal-model:heartbeat:v1";
const INTERNAL_MODEL_COMPETITION_ID="sr:competition:17";
const LOCK_TTL_MS=4*60*1000;
const shutdown=new AbortController();
let stopping=false;
let latestCycleStatus=null;
let cycleInProgress=false;
let heartbeatTimer=null;
let heartbeatWriteInFlight=false;
let activeLease=null;
function assertModelLease(){activeLease?.assertOwned();}

const parseJson=value=>{
  if(value&&typeof value==="object")return value;
  try{return value?JSON.parse(value):{};}catch{return {};}
};
const safeInt=(name,fallback,min,max)=>{
  const number=Number(process.env[name]??fallback);
  if(!Number.isSafeInteger(number)||number<min||number>max)throw new Error("INTERNAL_MODEL_CONFIG_INVALID");
  return number;
};
function logMarketBaselineDecision(event,market,decision,details={}){
  logger.info("Internal model market baseline decision",{
    eventId:event?.provider_event_id||null,
    marketCode:market?.marketCode||null,
    periodCode:market?.periodCode||null,
    lineValue:market?.lineValue??null,
    decision,
    ...details
  });
}
async function ensureRating(client,team){
  await client.query(`
    INSERT INTO sportsbook_internal_team_ratings(team_id,team_name)
    VALUES($1,$2) ON CONFLICT(team_id) DO UPDATE SET team_name=EXCLUDED.team_name
  `,[team.id,team.name]);
}
async function processVerifiedResults(limit=200){
  assertModelLease();
  const candidates=await query(`
    SELECT e.provider_event_id,e.provider_payload,e.scheduled_at,
           r.event_status,r.home_score,r.away_score
    FROM sportsbook_v2_events e
    JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
    LEFT JOIN sportsbook_internal_model_results processed
      ON processed.provider_event_id=e.provider_event_id
    WHERE processed.provider_event_id IS NULL
      AND e.competition_id=$2
      AND r.result_source='sportradar-soccer-v4'
      AND r.verified=TRUE AND lower(r.event_status)='closed'
      AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
      AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
    ORDER BY e.scheduled_at ASC,e.provider_event_id ASC
    LIMIT $1
  `,[limit,INTERNAL_MODEL_COMPETITION_ID]);
  let processed=0,skipped=0;
  for(const row of candidates.rows){
    assertModelLease();
    if(stopping)break;
    const pair=parseInternalModelTeamPair(row);
    if(!pair){skipped++;continue;}
    assertModelLease();
    const result=await tx(async client=>{
      assertModelLease();
      const eventLock=await client.query(
        "SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1 AND competition_id=$2 FOR UPDATE",
        [row.provider_event_id,INTERNAL_MODEL_COMPETITION_ID]
      );
      if(!eventLock.rowCount)return false;
      const exists=await client.query(
        "SELECT 1 FROM sportsbook_internal_model_results WHERE provider_event_id=$1",
        [row.provider_event_id]
      );
      if(exists.rowCount)return false;
      const outOfOrder = await client.query(`
        SELECT 1
        FROM sportsbook_internal_model_results processed
        JOIN sportsbook_v2_events processed_event
          ON processed_event.provider_event_id=processed.provider_event_id
        WHERE processed_event.competition_id=$3
          AND (processed.home_team_id=ANY($4::text[]) OR processed.away_team_id=ANY($4::text[]))
          AND (processed_event.scheduled_at,processed_event.provider_event_id) >
              ($1::timestamptz,$2::text)
        LIMIT 1
      `,[row.scheduled_at,row.provider_event_id,INTERNAL_MODEL_COMPETITION_ID,[pair.home.id,pair.away.id]]);
      if(outOfOrder.rowCount){
        skipped++;
        logger.warn("Internal model result arrived behind an already processed team match; replay required",{
          eventId:row.provider_event_id,scheduledAt:row.scheduled_at
        });
        return false;
      }
      assertModelLease();
      await ensureRating(client,pair.home);
      await ensureRating(client,pair.away);
      const ratingRows=await client.query(`
        SELECT team_id,elo_rating::text,matches_played,goals_for,goals_against
        FROM sportsbook_internal_team_ratings
        WHERE team_id=ANY($1::text[])
        ORDER BY team_id FOR UPDATE
      `,[[pair.home.id,pair.away.id]]);
      const byId=new Map(ratingRows.rows.map(item=>[item.team_id,item]));
      const homeRating=byId.get(pair.home.id),awayRating=byId.get(pair.away.id);
      const homeScore=Number(row.home_score),awayScore=Number(row.away_score);
      if(!Number.isSafeInteger(homeScore)||!Number.isSafeInteger(awayScore)||homeScore<0||awayScore<0){skipped++;return false;}
      const elo=updateEloRatings({
        homeRating:Number(homeRating.elo_rating),awayRating:Number(awayRating.elo_rating),
        homeScore,awayScore
      });
      await client.query(`
        UPDATE sportsbook_internal_team_ratings
        SET elo_rating=$2,matches_played=matches_played+1,
            goals_for=goals_for+$3,goals_against=goals_against+$4,updated_at=now()
        WHERE team_id=$1
      `,[pair.home.id,elo.homeRating,homeScore,awayScore]);
      await client.query(`
        UPDATE sportsbook_internal_team_ratings
        SET elo_rating=$2,matches_played=matches_played+1,
            goals_for=goals_for+$3,goals_against=goals_against+$4,updated_at=now()
        WHERE team_id=$1
      `,[pair.away.id,elo.awayRating,awayScore,homeScore]);
      assertModelLease();
      await client.query(`
        INSERT INTO sportsbook_internal_model_results(
          provider_event_id,home_team_id,away_team_id,home_score,away_score,
          home_elo_before,away_elo_before
        ) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(provider_event_id) DO NOTHING
      `,[row.provider_event_id,pair.home.id,pair.away.id,homeScore,awayScore,
        Number(homeRating.elo_rating),Number(awayRating.elo_rating)]);
      return true;
    });
    if(result)processed++;
  }
  return {candidates:candidates.rowCount,processed,skipped};
}
async function loadRatings(home,away){
  await tx(async client=>{
    await ensureRating(client,home);
    await ensureRating(client,away);
  });
  const result=await query(`
    SELECT rating.team_id,rating.elo_rating::text,rating.goals_for,rating.goals_against,
           COUNT(model_result.provider_event_id) FILTER (
             WHERE model_event.competition_id=$2
           )::int AS competition_matches,
           COALESCE(BOOL_OR(model_event.competition_id<>$2),FALSE) AS has_cross_competition_history
    FROM sportsbook_internal_team_ratings rating
    LEFT JOIN sportsbook_internal_model_results model_result
      ON model_result.home_team_id=rating.team_id OR model_result.away_team_id=rating.team_id
    LEFT JOIN sportsbook_v2_events model_event
      ON model_event.provider_event_id=model_result.provider_event_id
    WHERE rating.team_id=ANY($1::text[])
    GROUP BY rating.team_id,rating.elo_rating,rating.goals_for,rating.goals_against
  `,[[home.id,away.id],INTERNAL_MODEL_COMPETITION_ID]);
  const map=new Map(result.rows.map(row=>[row.team_id,row]));
  const h=map.get(home.id),a=map.get(away.id);
  return {
    homeRating:Number(h.elo_rating),awayRating:Number(a.elo_rating),
    homeMatches:Number(h.competition_matches),awayMatches:Number(a.competition_matches),
    homeCrossCompetitionHistory:h.has_cross_competition_history===true,
    awayCrossCompetitionHistory:a.has_cross_competition_history===true,
    homeGoalsFor:Number(h.goals_for),homeGoalsAgainst:Number(h.goals_against),
    awayGoalsFor:Number(a.goals_for),awayGoalsAgainst:Number(a.goals_against)
  };
}

const FIXTURE_BATCH_CURSOR_KEY="sportsbook:internal-model:fixture-batch:v1";

async function publishMarkets({limit=100,marginBps=500,expirySeconds=900,lookaheadHours=12}={}){
  assertModelLease();
  const marketPublicationEnabled=process.env.SPORTSBOOK_MARKET_PUBLICATION_ENABLED==="true";
  if(!marketPublicationEnabled){
    return {
      fixtures:0,eligibleFixtures:0,fixtureBatchTruncated:false,lookaheadHours,
      events:0,markets:0,selections:0,skipped:0,unpriceable:0,failed:0,
      publishConcurrency:safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2),
      pricingSource:"gasterus-elo-poisson-internal",
      publicationGate:"MARKET_PUBLICATION_FLAG_DISABLED",
      marketPublicationEnabled:false,providerBaselineRequired:true,interrupted:stopping
    };
  }
  if(stopping)return {
    fixtures:0,eligibleFixtures:0,fixtureBatchTruncated:false,lookaheadHours,
    events:0,markets:0,selections:0,skipped:0,unpriceable:0,failed:0,
    publishConcurrency:safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2),
    pricingSource:"gasterus-elo-poisson-internal",providerBaselineRequired:false,interrupted:true
  };
  const batchSequence=Number(await redis.incr(FIXTURE_BATCH_CURSOR_KEY));
  if(batchSequence===1)await redis.expire(FIXTURE_BATCH_CURSOR_KEY,7*24*60*60);
  // Fixture freshness is a hard 15-minute safety boundary. Do not make
  // this value operator-configurable: a larger value can expose stale fixtures.
  const fixtureMaxAgeSeconds=900;
  const eligibleResult=await query(
    "SELECT e.provider_event_id,e.home_name,e.away_name,e.scheduled_at,e.provider_payload,"+
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,"+
    "COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,(e.provider_payload->'sport_event'->>'start_time_confirmed')::boolean,FALSE) AS start_time_confirmed "+
    "FROM sportsbook_v2_events e WHERE e.sport_id='sr:sport:1' AND e.competition_id=$3 "+
    "AND e.scheduled_at > now()+interval '5 minutes' "+
    "AND e.scheduled_at < now()+($1::int * interval '1 hour') "+
    "AND e.snapshot_at IS NOT NULL "+
    "AND e.snapshot_at > now()-($2::int * interval '1 second') "+
    "AND e.snapshot_at <= now()+interval '60 seconds' "+
    // Both local receipt and provider generation timestamps must remain fresh.
    "AND e.provider_generated_at IS NOT NULL "+
    "AND e.provider_generated_at > now()-($2::int * interval '1 second') "+
    "AND e.provider_generated_at <= now()+interval '60 seconds' "+
    "AND lower(e.event_status) IN ('not_started','scheduled') "+
    "AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,(e.provider_payload->'sport_event'->>'start_time_confirmed')::boolean,FALSE)=TRUE "+
    "AND NOT EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) "+
    "ORDER BY e.scheduled_at,e.provider_event_id",
    [lookaheadHours,fixtureMaxAgeSeconds,INTERNAL_MODEL_COMPETITION_ID]
  );
  const eligibleFixtureCount=Number(eligibleResult.rowCount||0);
  const fixtureBatch=selectFixtureBatchPage(eligibleResult.rows,{limit,batchSequence});
  const baselineByEvent=await loadRegularV1Baseline(fixtureBatch.map(row=>row.provider_event_id));
  await query("SELECT public.activate_observed_regular_v1_ft_mappings()");
  const mappingResult=await query(
    "SELECT market_code,period_code FROM sportsbook_v2_provider_market_mappings "+
    "WHERE provider_product='oddscomparison-regular-v1' AND sport_id='sr:sport:1' "+
    "AND mapping_status='VERIFIED' AND enabled=TRUE"
  );
  const verifiedMappingKeys=new Set((mappingResult.rows||[]).map(row=>
    String(row.market_code||"").toUpperCase()+":"+String(row.period_code||"").toUpperCase()
  ));
  // Member prices are internal. Publication is gated by the enabled GASTERUS
  // settlement catalog, never by the optional Regular v1 benchmark feed.
  const settlementCatalogResult=await query(
    "SELECT market_code FROM sportsbook_v2_market_catalog "+
    "WHERE sport_id='sr:sport:1' AND enabled=TRUE AND settlement_rule=market_code"
  );
  const enabledSettlementMarketCodes=new Set((settlementCatalogResult.rows||[]).map(row=>
    String(row.market_code||"").toUpperCase()
  ));

  let skipped=0,unpriceable=0,failed=0,mappingMissing=0;
  let coldStartShadowFixtures=0;
  let baselineMissing=0,baselineRejected=0,baselineValidated=0;
  const marketTasks=[];
  for(const event of fixtureBatch){
    assertModelLease();
    if(stopping)break;
    const pair=parseInternalModelTeamPair(event);
    if(!pair){skipped++;continue;}
    const ratings=await loadRatings(pair.home,pair.away);
    // Elo ratings are rebuilt from verified EPL results only. Other-competition
    // result rows remain stored but must not contaminate or veto EPL pricing.
    const model=calculateSoccerFairMarkets(ratings);
    const baselines=baselineByEvent.get(event.provider_event_id)||[];
    const mainMarkets=selectMainSoccerMarkets(model.markets,baselines);
    if(ratings.homeMatches<3||ratings.awayMatches<3) coldStartShadowFixtures++;
    for(const market of mainMarkets){
      // A provider mapping proves only market identity/settlement semantics;
      // it is never a source of member probabilities or odds.
      const mappingKey=market.marketCode+":"+market.periodCode;
      if(!isInternalMarketSettlementEnabled(market.marketCode,enabledSettlementMarketCodes)){
        skipped++;mappingMissing++;
        logMarketBaselineDecision(event,market,"REJECTED",{reason:"SETTLEMENT_MARKET_DISABLED"});
        continue;
      }
      // Provider mapping observations remain diagnostic/benchmark evidence;
      // they do not gate the independent GASTERUS settlement contract.
      if(!verifiedMappingKeys.has(mappingKey)){
        mappingMissing++;
        logMarketBaselineDecision(event,market,"DIAGNOSTIC",{reason:"PROVIDER_MAPPING_NOT_VERIFIED"});
      }
      // Regular v1 is a benchmark only. Member probabilities and prices are
      // generated exclusively by the internal Elo/Poisson model.
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,marketCode:market.marketCode,
        hasBaseline:false,homeMatches:ratings.homeMatches,awayMatches:ratings.awayMatches
      });
      if(!publishable){
        skipped++;
        logMarketBaselineDecision(event,market,"REJECTED",{
          reason:"MODEL_CALIBRATION_NOT_MET",
          homeMatches:ratings.homeMatches,awayMatches:ratings.awayMatches
        });
        continue;
      }
      const baseline=baselines.find(item=>
        item.marketCode===market.marketCode&&item.periodCode===market.periodCode&&
        (item.lineValue===null?market.lineValue===null:
          Number.isFinite(Number(market.lineValue))&&Math.abs(Number(item.lineValue)-Number(market.lineValue))<1e-8)
      );
      if(!baseline){
        skipped++;baselineMissing++;
        logMarketBaselineDecision(event,market,"REJECTED",{
          reason:"BASELINE_MISSING",availableBaselineMarkets:baselines.length
        });
        continue;
      }
      const baselineBySelection=new Map(baseline.selections.map(item=>[
        String(item.selectionCode).toUpperCase(),Number(item.fairProbability)
      ]));
      const modelBySelection=new Map(market.selections.map(item=>[
        String(item.selectionCode).toUpperCase(),Number(item.fairProbability)
      ]));
      const selectionCodes=[...modelBySelection.keys()];
      if(selectionCodes.length!==baselineBySelection.size||
         selectionCodes.some(code=>!baselineBySelection.has(code))){
        skipped++;baselineRejected++;
        logMarketBaselineDecision(event,market,"REJECTED",{
          reason:"BASELINE_SELECTION_MISMATCH",
          modelSelectionCodes:selectionCodes,
          baselineSelectionCodes:[...baselineBySelection.keys()]
        });
        continue;
      }
      const maxProbabilityDelta=Math.max(...selectionCodes.map(code=>
        Math.abs(modelBySelection.get(code)-baselineBySelection.get(code))
      ));
      const pricingEvidence={
        source:baseline.source,
        providerEventId:event.provider_event_id,
        marketCode:market.marketCode,
        periodCode:market.periodCode,
        lineValue:market.lineValue===null?null:Number(market.lineValue),
        sourceUpdatedAt:baseline.sourceUpdatedAt,
        validUntil:baseline.validUntil,
        providerMarketKeys:baseline.providerMarketKeys,
        bookCount:baseline.bookCount,
        modelBlendBps:0,
        maxProbabilityDelta
      };
      const publicationGate=evaluateMarketPublicationGate({
        publicationEnabled:marketPublicationEnabled,
        providerBaselineEvidence:pricingEvidence,
        expectedMarket:{
          providerEventId:event.provider_event_id,
          marketCode:market.marketCode,
          periodCode:market.periodCode,
          lineValue:market.lineValue===null?null:Number(market.lineValue)
        }
      });
      if(!publicationGate.allowed){
        skipped++;baselineRejected++;
        logMarketBaselineDecision(event,market,"REJECTED",{
          reason:publicationGate.reason,
          bookCount:baseline.bookCount,
          maxProbabilityDelta,
          maxProbabilityDeltaLimit:0.10,
          sourceUpdatedAt:baseline.sourceUpdatedAt,
          validUntil:baseline.validUntil
        });
        continue;
      }
      baselineValidated++;
      logMarketBaselineDecision(event,market,"VALIDATED",{
        source:baseline.source,bookCount:baseline.bookCount,
        maxProbabilityDelta,maxProbabilityDeltaLimit:0.10,
        sourceUpdatedAt:baseline.sourceUpdatedAt,validUntil:baseline.validUntil
      });
      marketTasks.push({eventId:event.provider_event_id,market:{...market,pricingEvidence}});
    }
  }

  // The shared Supabase session pool is intentionally capped at two connections.
  // Keep model publication bounded to the actual database pool budget.
  const publishConcurrency=safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2);
  const outcomes=await mapWithConcurrency(marketTasks,publishConcurrency,async({eventId,market})=>{
    assertModelLease();
    if(stopping)return {eventId,market,published:{skipped:true}};
    try{
      assertModelLease();
      const published=await createInternalSportsbookMarket({
        actorType:"RISK_ENGINE",
        redisClient:redis,
        input:{
          providerEventId:eventId,
          marketCode:market.marketCode,
          periodCode:market.periodCode,
          lineValue:market.lineValue,
          marginBps,
          expirySeconds,
          oddsOrigin:"MODEL",
          pricingEvidence:market.pricingEvidence,
          selections:market.selections.map(item=>({
            selectionCode:item.selectionCode,
            fairProbability:item.fairProbability
          }))
        }
      });
      return {eventId,market,published};
    }catch(error){
      return {eventId,market,error};
    }
  },{shouldStop:()=>stopping});

  let markets=0,selections=0;
  const publishedEvents=new Set();
  for(const outcome of outcomes){
    if(!outcome){skipped++;continue;}
    const {eventId,market}=outcome;
    if(outcome.error){
      const error=outcome.error;
      if(error?.code==="INTERNAL_ODDS_OUT_OF_RANGE"&&
         ["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"].includes(market.marketCode)&&
         Number.isFinite(market.lineValue)){
        skipped++;unpriceable++;
        logger.info("Internal model market skipped: outside supported odds range",{
          eventId,marketCode:market.marketCode,
          periodCode:market.periodCode,lineValue:market.lineValue,code:error.code,maxDecimalOdds:1000
        });
        continue;
      }
      failed++;
      logger.warn("Internal model market publish rejected",{
        eventId,marketCode:market.marketCode,
        periodCode:market.periodCode,lineValue:market.lineValue,
        code:error?.code||"INTERNAL_MODEL_MARKET_PUBLISH_FAILED",
        errorName:String(error?.name||"Error").slice(0,80),
        errorMessage:String(error?.message||"Unknown pricing publish failure").replace(/[\\r\\n]+/g," ").slice(0,240)
      });
      continue;
    }
    if(outcome.published.skipped){
      skipped++;
      logMarketBaselineDecision({provider_event_id:eventId},market,"SKIPPED",{
        reason:outcome.published.reason||"MARKET_PUBLISH_SKIPPED"
      });
      continue;
    }
    markets++;
    selections+=outcome.published.selections?.length||0;
    publishedEvents.add(eventId);
    logMarketBaselineDecision({provider_event_id:eventId},market,"PUBLISHED",{
      marketId:outcome.published.marketId||null,
      selectionCount:outcome.published.selections?.length||0
    });
  }

  const fixtureIds=fixtureBatch.map(row=>row.provider_event_id);
  const cleanup=!stopping&&fixtureIds.length
    ?await suspendStaleModelMarkets(query,marketTasks,fixtureIds)
    :{expectedMainMarkets:0,suspendedMarkets:0,suspendedSelections:0};
  if(cleanup.suspendedMarkets>0){
    try{
      const snapshot=await readInternalSportsbookSnapshot({publicOnly:true});
      const published=await publishSportsbookEvent("SNAPSHOT",{...snapshot,reason:"MODEL_CLEANUP"},{redisClient:redis});
      if(!published)logger.warn("Internal model cleanup snapshot publish unavailable");
    }catch(error){logger.warn("Internal model cleanup snapshot refresh failed",{code:error?.code||"SPORTSBOOK_SNAPSHOT_FAILED"});}
  }
  const fixtureBatchTruncated=eligibleFixtureCount>fixtureBatch.length;
  return {
    fixtures:fixtureBatch.length,eligibleFixtures:eligibleFixtureCount,fixtureBatchTruncated,
    lookaheadHours,fixtureMaxAgeSeconds,events:publishedEvents.size,markets,selections,skipped,
    unpriceable,failed,publishConcurrency,
    coldStartShadowFixtures,mappingMissing,baselineMissing,baselineRejected,baselineValidated,
    expectedMainMarkets:cleanup.expectedMainMarkets,
    suspendedMarkets:cleanup.suspendedMarkets,
    suspendedSelections:cleanup.suspendedSelections,
    pricingSource:"gasterus-elo-poisson-internal",
    regularV1Role:"benchmark-only",
    providerBaselineRequired:true,interrupted:stopping
  };
}
async function refreshHeartbeat(){
  if(heartbeatWriteInFlight||stopping)return;
  heartbeatWriteInFlight=true;
  try{
    await writeInternalModelHeartbeat(redis,latestCycleStatus,{
      now:Date.now(),
      cycleInProgress
    });
  }finally{
    heartbeatWriteInFlight=false;
  }
}

async function runCycle(){
  if(stopping)return {skipped:"shutdown"};
  const token=randomUUID();
  const locked=await redis.set(LOCK_KEY,token,{NX:true,PX:LOCK_TTL_MS});
  if(!locked){
    const [leaseTtlMs,ownerHeartbeatAt]=await Promise.all([
      redis.pTTL(LOCK_KEY).catch(()=>null),
      redis.get(HEARTBEAT_KEY).catch(()=>null)
    ]);
    logger.warn("Internal model cycle waiting for lease",{leaseTtlMs,ownerHeartbeatAt});
    return {skipped:"another internal model worker owns the lease",leaseTtlMs};
  }
  cycleInProgress=true;
  try{
    activeLease=await createRedisLease({redis,key:LOCK_KEY,token,ttlMs:LOCK_TTL_MS,renewIntervalMs:60_000,onLost:error=>{logger.error("Internal model lease lost; stopping cycle fail-closed",{code:error?.code||"WORKER_LEASE_LOST"});stopping=true;shutdown.abort();}});
    assertModelLease();
    const safetyCleanup=await suspendExpiredOrStaleModelMarkets(query);
    if(safetyCleanup.suspendedMarkets>0||safetyCleanup.suspendedSelections>0){
      assertModelLease();
      const snapshot=await readInternalSportsbookSnapshot({publicOnly:true});
      const published=await publishSportsbookEvent("SNAPSHOT",{...snapshot,reason:"UNSAFE_MARKET_SWEEP"},{redisClient:redis});
      if(!published)logger.warn("Unsafe market sweep snapshot publish unavailable");
      logger.warn("Expired or stale internal model markets suspended",safetyCleanup);
    }
    const resultsBatchLimit=safeInt("SPORTSBOOK_INTERNAL_MODEL_RESULTS_BATCH",200,1,1000);
    const resultSync=await processVerifiedResults(resultsBatchLimit);
    if(stopping)return {skipped:"shutdown",resultSync};
    // Never publish prices from a partially caught-up rating state. A full batch
    // means more verified results may remain; one skipped verified row means
    // its team/score data needs investigation before publication can resume.
    if(resultSync.candidates>=resultsBatchLimit||resultSync.skipped>0){
      const status={
        healthy:false,completedAt:new Date().toISOString(),resultSync,
        published:{skipped:true,reason:"verified result backlog or invalid model input"}
      };
      latestCycleStatus=status;
      await refreshHeartbeat();
      return status;
    }
    assertModelLease();
    const published=await publishMarkets({
      limit:safeInt("SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",100,1,100),
      marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
      expirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900),
      lookaheadHours:safeInt("SPORTSBOOK_INTERNAL_MODEL_LOOKAHEAD_HOURS",12,1,72)
    });
    if(stopping)return {skipped:"shutdown",resultSync,published};
    const status={
      healthy:published.failed===0&&published.unpriceable===0,
      completedAt:new Date().toISOString(),
      resultSync,published
    };
    latestCycleStatus=status;
    await refreshHeartbeat();
    return status;
  }finally{
    await activeLease?.stop();
    activeLease=null;
    cycleInProgress=false;
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
    await refreshHeartbeat().catch(error=>logger.warn("Internal model heartbeat refresh failed",{code:error?.code||"INTERNAL_MODEL_HEARTBEAT_FAILED"}));
  }
}

async function main(){
  if(process.env.SPORTSBOOK_INTERNAL_MODEL_ENABLED!=="true"){
    logger.info("GASTERUS internal model worker disabled by explicit configuration");
    return;
  }
  await connectRedis();
  const previousStatus=parseJson(await redis.get(STATUS_KEY));
  const hasCycleEvidence=previousStatus&&typeof previousStatus==="object"&&(
    previousStatus.completedAt||previousStatus.errorCode||
    Number.isSafeInteger(previousStatus.published?.failed)
  );
  if(hasCycleEvidence){
    latestCycleStatus=previousStatus;
  }else{
    const recovered=await query(`
      SELECT COUNT(*) FILTER(
        WHERE status='ACTIVE' AND odds_expires_at>now()
      )::int AS fresh_markets,
      MAX(updated_at) FILTER(
        WHERE status='ACTIVE' AND odds_expires_at>now()
      ) AS last_updated_at
      FROM sportsbook_internal_markets
      WHERE odds_origin='MODEL'
    `);
    latestCycleStatus=recoverInternalModelStatus(recovered.rows[0])||previousStatus||null;
  }
  await refreshHeartbeat();
  heartbeatTimer=setInterval(()=>{
    void refreshHeartbeat().catch(error=>logger.warn("Internal model heartbeat refresh failed",{code:error?.code||"INTERNAL_MODEL_HEARTBEAT_FAILED"}));
  },60_000);
  heartbeatTimer.unref?.();
  const intervalMs=safeInt("SPORTSBOOK_INTERNAL_MODEL_POLL_SECONDS",60,30,900)*1000;
  logger.info("GASTERUS internal Soccer Elo/Poisson model worker started",{
    intervalSeconds:intervalMs/1000,
    marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
    oddsExpirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900),
    providerBaselineRequired:false
  });
  while(!stopping){
    let nextDelayMs=intervalMs;
    try{
      const cycle=await runCycle();
      logger.info("GASTERUS internal model cycle",cycle);
      if(cycle?.skipped)nextDelayMs=30_000;
    }catch(error){
      logger.error("GASTERUS internal model cycle failed",{
        code:error?.code||error?.message||"INTERNAL_MODEL_CYCLE_FAILED"
      });
      latestCycleStatus={
        healthy:false,completedAt:new Date().toISOString(),
        errorCode:error?.code||"INTERNAL_MODEL_CYCLE_FAILED"
      };
      cycleInProgress=false;
      await refreshHeartbeat().catch(()=>{});
    }
    await sleep(nextDelayMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}
function requestShutdown(signal){
  if(stopping)return;
  stopping=true;
  shutdown.abort();
  logger.info("Internal model worker received shutdown signal",{signal,cycleInProgress});
}
process.once("SIGTERM",()=>requestShutdown("SIGTERM"));
process.once("SIGINT",()=>requestShutdown("SIGINT"));
main().catch(error=>{
  logger.error("GASTERUS internal model worker failed to start",{code:error?.code||"INTERNAL_MODEL_WORKER_START_FAILED"});
  process.exitCode=1;
}).finally(async()=>{
  if(heartbeatTimer)clearInterval(heartbeatTimer);
  const closeResult=await closeWorkerResources({
    closeRedis,closeDatabase,timeoutMs:4_000
  });
  if(closeResult.timedOut||closeResult.failed){
    logger.error("Internal model worker resource shutdown exceeded its deadline; exiting after cycle drain",{
      timeoutMs:4_000,timedOut:closeResult.timedOut,failed:closeResult.failed,
      durationMs:closeResult.durationMs
    });
    await new Promise(resolve=>setTimeout(resolve,25));
    process.exit(Number.isInteger(process.exitCode)?process.exitCode:0);
  }
  logger.info("Internal model worker shutdown complete",{durationMs:closeResult.durationMs});
});
