import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, query, tx, pool } from "../db.js";
import { isExpectedPrematchTransition, sanitizeErrorMessage } from "./internal-model-publish-errors.js";
import { logger } from "../logger.js";
import { createInternalSportsbookMarket } from "./internal-market-service.js";
import { blendBaselineProbabilities, loadRegularV1Baseline } from "./baseline-pricing.js";
import { calculateAdaptiveModelBlendBps, calculateSoccerFairMarkets, selectMainSoccerMarkets, rebuildEloRatingsFromResults, shouldPublishInternalSoccerMarket } from "./internal-soccer-model.js";
import { recoverInternalModelStatus, writeInternalModelHeartbeat } from "./internal-model-heartbeat.js";
import { mapWithConcurrency } from "./bounded-map.js";
import { closeWorkerResources } from "./worker-shutdown.js";
import { selectFixtureBatchPage } from "./internal-model-fixture-batch.js";
import { suspendStaleModelMarkets } from "./market-cleanup.js";

const LOCK_KEY="sportsbook:internal-model:lock:v4";
const STATUS_KEY="sportsbook:internal-model:status:v1";
const HEARTBEAT_KEY="sportsbook:internal-model:heartbeat:v1";
const MODEL_VERSION=String(process.env.SPORTSBOOK_INTERNAL_MODEL_VERSION||"gasterus-soccer-elo-poisson-v1").trim();
const LOCK_TTL_MS=4*60*1000;
const shutdown=new AbortController();
let stopping=false;
let latestCycleStatus=null;
let cycleInProgress=false;
let heartbeatTimer=null;
let heartbeatWriteInFlight=false;
let leaseTimer=null;

const parseJson=value=>{
  if(value&&typeof value==="object")return value;
  try{return value?JSON.parse(value):{};}catch{return {};}
};
const safeInt=(name,fallback,min,max)=>{
  const number=Number(process.env[name]??fallback);
  if(!Number.isSafeInteger(number)||number<min||number>max)throw new Error("INTERNAL_MODEL_CONFIG_INVALID");
  return number;
};
function teamFromEvent(event,qualifier){
  const payload=parseJson(event.provider_payload);
  const competitors=payload?.sport_event?.competitors;
  if(!Array.isArray(competitors))return null;
  const team=competitors.find(item=>String(item?.qualifier||"").toLowerCase()===qualifier);
  if(!team?.name)return null;
  const name=String(team.name).trim().slice(0,180);
  const rawId=String(team.id||"").trim();
  const id=/^sr:competitor:\d+$/.test(rawId)
    ? rawId
    : "name:"+createHash("sha256").update(name.toLowerCase()).digest("hex").slice(0,32);
  return {id,name};
}
function parseTeamPair(event){
  const home=teamFromEvent(event,"home"),away=teamFromEvent(event,"away");
  if(!home||!away||home.id===away.id)return null;
  return {home,away};
}
async function ensureRating(client,team){
  await client.query(`
    INSERT INTO sportsbook_internal_team_ratings(team_id,team_name)
    VALUES($1,$2) ON CONFLICT(team_id) DO UPDATE SET team_name=EXCLUDED.team_name
  `,[team.id,team.name]);
}
function isEligibleModelResult(result) {
  const payload=parseJson(result?.provider_payload);
  const soccer=payload?.soccer_v4||{};
  return result?.result_source==="sportradar-soccer-v4"&&
    result?.verified===true&&String(result?.event_status||"").toLowerCase()==="closed"&&
    result?.home_score!==null&&result?.home_score!==undefined&&
    result?.away_score!==null&&result?.away_score!==undefined&&
    Number.isSafeInteger(Number(result.home_score))&&Number(result.home_score)>=0&&
    Number.isSafeInteger(Number(result.away_score))&&Number(result.away_score)>=0&&
    String(soccer.score_period||"")==="NORMAL_TIME"&&
    String(soccer.validation_required||"false").toLowerCase()!=="true"&&
    String(soccer.decided_by_fed||"false").toLowerCase()!=="true"&&
    String(soccer.scout_abandoned||"false").toLowerCase()!=="true";
}

async function rebuildInternalModelRatings() {
  let replayed=0;
  await tx(async client=>{
    // Match the write order used by result ingestion: team ratings, then model results.
    await client.query("LOCK TABLE sportsbook_internal_team_ratings IN SHARE ROW EXCLUSIVE MODE");
    await client.query("LOCK TABLE sportsbook_internal_model_results IN SHARE ROW EXCLUSIVE MODE");
    const history=await client.query(`
      SELECT mr.provider_event_id,mr.home_team_id,mr.away_team_id,
             mr.home_score,mr.away_score,e.scheduled_at
      FROM sportsbook_internal_model_results mr
      JOIN sportsbook_v2_events e ON e.provider_event_id=mr.provider_event_id
      ORDER BY e.scheduled_at ASC,mr.provider_event_id ASC
    `);
    const replay=rebuildEloRatingsFromResults(history.rows);
    replayed=replay.results.length;
    await client.query(`
      UPDATE sportsbook_internal_team_ratings
      SET elo_rating=1500,matches_played=0,goals_for=0,goals_against=0,updated_at=now()
    `);
    if(replay.ratings.length){
      const teamIds=replay.ratings.map(row=>row.teamId);
      const eloRatings=replay.ratings.map(row=>row.eloRating);
      const matchesPlayed=replay.ratings.map(row=>row.matchesPlayed);
      const goalsFor=replay.ratings.map(row=>row.goalsFor);
      const goalsAgainst=replay.ratings.map(row=>row.goalsAgainst);
      await client.query(`
        INSERT INTO sportsbook_internal_team_ratings(
          team_id,team_name,elo_rating,matches_played,goals_for,goals_against
        )
        SELECT source.team_id,COALESCE(existing.team_name,source.team_id),
               source.elo_rating,source.matches_played,source.goals_for,source.goals_against
        FROM unnest($1::text[],$2::numeric[],$3::integer[],$4::integer[],$5::integer[])
          AS source(team_id,elo_rating,matches_played,goals_for,goals_against)
        LEFT JOIN sportsbook_internal_team_ratings existing
          ON existing.team_id=source.team_id
        ON CONFLICT(team_id) DO UPDATE SET
          elo_rating=EXCLUDED.elo_rating,
          matches_played=EXCLUDED.matches_played,
          goals_for=EXCLUDED.goals_for,
          goals_against=EXCLUDED.goals_against,
          updated_at=now()
      `,[teamIds,eloRatings,matchesPlayed,goalsFor,goalsAgainst]);
    }
    if(replay.results.length){
      await client.query(`
        UPDATE sportsbook_internal_model_results AS target
        SET home_elo_before=source.home_elo_before,
            away_elo_before=source.away_elo_before
        FROM unnest($1::text[],$2::numeric[],$3::numeric[])
          AS source(provider_event_id,home_elo_before,away_elo_before)
        WHERE target.provider_event_id=source.provider_event_id
      `,[
        replay.results.map(row=>row.providerEventId),
        replay.results.map(row=>row.homeEloBefore),
        replay.results.map(row=>row.awayEloBefore)
      ]);
    }
  });
  return replayed;
}

async function processVerifiedResults(limit=200){
  const candidates=await query(`
    SELECT e.provider_event_id,e.provider_payload,e.scheduled_at,
           r.result_source,r.verified,r.event_status,r.home_score,r.away_score,r.provider_payload AS result_payload,
           processed.home_team_id AS processed_home_team_id,
           processed.away_team_id AS processed_away_team_id,
           processed.home_score AS processed_home_score,
           processed.away_score AS processed_away_score
    FROM sportsbook_v2_events e
    JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
    LEFT JOIN sportsbook_internal_model_results processed
      ON processed.provider_event_id=e.provider_event_id
    WHERE r.result_source='sportradar-soccer-v4'
      AND r.verified=TRUE AND lower(r.event_status)='closed'
      AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
      AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
      AND (
        processed.provider_event_id IS NULL OR
        processed.home_score IS DISTINCT FROM r.home_score OR
        processed.away_score IS DISTINCT FROM r.away_score OR
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(e.provider_payload->'sport_event'->'competitors')='array'
              THEN e.provider_payload->'sport_event'->'competitors'
              ELSE '[]'::jsonb END
          ) competitor
          WHERE lower(competitor->>'qualifier')='home'
            AND competitor->>'id' ~ '^sr:competitor:[0-9]+
    ORDER BY e.scheduled_at ASC,e.provider_event_id ASC
    LIMIT $1
  `,[limit]);
  let processed=0,skipped=0,removed=0;
  for(const row of candidates.rows){
    if(stopping)break;
    const pair=parseTeamPair(row);
    if(!pair){
      const deleted=await tx(client=>client.query(
        "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
        [row.provider_event_id]
      ));
      if(deleted.rowCount)removed++;
      skipped++;
      continue;
    }
    const changed=await tx(async client=>{
      const current=await client.query(`
        SELECT e.provider_payload,r.result_source,r.verified,r.event_status,
               r.home_score,r.away_score,r.provider_payload AS result_payload
        FROM sportsbook_v2_events e
        JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
        WHERE e.provider_event_id=$1
        FOR UPDATE OF e,r
      `,[row.provider_event_id]);
      if(!current.rowCount)return false;
      const latest=current.rows[0];
      if(!isEligibleModelResult({
        ...latest,
        provider_payload:latest.result_payload
      }))return false;
      const latestPair=parseTeamPair({provider_payload:latest.provider_payload});
      if(!latestPair){
        const deleted=await client.query(
          "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
          [row.provider_event_id]
        );
        return {updated:false,removed:deleted.rowCount>0};
      }
      await ensureRating(client,latestPair.home);
      await ensureRating(client,latestPair.away);
      const result=await client.query(`
        INSERT INTO sportsbook_internal_model_results(
          provider_event_id,home_team_id,away_team_id,home_score,away_score,
          home_elo_before,away_elo_before
        ) VALUES($1,$2,$3,$4,$5,1500,1500)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          home_team_id=EXCLUDED.home_team_id,
          away_team_id=EXCLUDED.away_team_id,
          home_score=EXCLUDED.home_score,
          away_score=EXCLUDED.away_score,
          processed_at=now()
        WHERE sportsbook_internal_model_results.home_team_id IS DISTINCT FROM EXCLUDED.home_team_id
           OR sportsbook_internal_model_results.away_team_id IS DISTINCT FROM EXCLUDED.away_team_id
           OR sportsbook_internal_model_results.home_score IS DISTINCT FROM EXCLUDED.home_score
           OR sportsbook_internal_model_results.away_score IS DISTINCT FROM EXCLUDED.away_score
        RETURNING provider_event_id
      `,[
        row.provider_event_id,latestPair.home.id,latestPair.away.id,
        Number(latest.home_score),Number(latest.away_score)
      ]);
      return {updated:result.rowCount>0,removed:false};
    });
    if(changed.updated)processed++;
    else if(changed.removed)removed++;
    else skipped++;
  }

  const invalid=await query(`
    SELECT mr.provider_event_id
    FROM sportsbook_internal_model_results mr
    LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=mr.provider_event_id
    WHERE r.provider_event_id IS NULL
       OR r.result_source IS DISTINCT FROM 'sportradar-soccer-v4'
       OR r.verified IS DISTINCT FROM TRUE
       OR lower(COALESCE(r.event_status,''))<>'closed'
       OR r.home_score IS NULL OR r.away_score IS NULL
       OR COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')<>'NORMAL_TIME'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')='true'
  `);
  if(invalid.rowCount){
    const removedRows=await tx(client=>client.query(`
      DELETE FROM sportsbook_internal_model_results mr
      WHERE mr.provider_event_id=ANY($1::text[])
        AND NOT EXISTS(
          SELECT 1 FROM sportsbook_v2_event_results r
          WHERE r.provider_event_id=mr.provider_event_id
            AND r.result_source='sportradar-soccer-v4'
            AND r.verified=TRUE AND lower(r.event_status)='closed'
            AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
            AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
        )
      RETURNING mr.provider_event_id
    `,[invalid.rows.map(row=>row.provider_event_id)]));
    removed+=removedRows.rowCount;
  }

  const replayed=processed||removed?await rebuildInternalModelRatings():0;
  return {candidates:candidates.rowCount,processed,removed,skipped,replayed};
}
async function loadRatingsForTeams(teams){
  const uniqueTeams=[...new Map(teams.map(team=>[team.id,team])).values()];
  if(!uniqueTeams.length)return new Map();
  const teamIds=uniqueTeams.map(team=>team.id);
  const teamNames=uniqueTeams.map(team=>team.name);
  await tx(async client=>{
    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(team_id,team_name)
      SELECT team_id,team_name
      FROM unnest($1::text[],$2::text[]) AS team_rows(team_id,team_name)
      ON CONFLICT(team_id) DO UPDATE SET team_name=EXCLUDED.team_name
    `,[teamIds,teamNames]);
  });
  const result=await query(`
    SELECT team_id,elo_rating::text,matches_played,goals_for,goals_against
    FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])
  `,[teamIds]);
  return new Map(result.rows.map(row=>[row.team_id,{
    eloRating:Number(row.elo_rating),
    matchesPlayed:Number(row.matches_played),
    goalsFor:Number(row.goals_for),
    goalsAgainst:Number(row.goals_against)
  }]));
}

const FIXTURE_BATCH_CURSOR_KEY="sportsbook:internal-model:fixture-batch:v1";

async function publishMarkets({limit=100,marginBps=500,expirySeconds=900,lookaheadHours=12}={}){
  const publishStartedAt=Date.now();
  if(stopping)return {
    fixtures:0,eligibleFixtures:0,fixtureBatchTruncated:false,lookaheadHours,
    events:0,markets:0,selections:0,skipped:0,unpriceable:0,failed:0,eventStateChanged:0,
    marketPreparationDurationMs:0,databasePublishDurationMs:0,durationMs:Date.now()-publishStartedAt,
    publishConcurrency:safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2),
    pricingSource:"gasterus-elo-poisson-internal",providerBaselineRequired:false,interrupted:true
  };
  const batchSequence=Number(await redis.incr(FIXTURE_BATCH_CURSOR_KEY));
  if(batchSequence===1)await redis.expire(FIXTURE_BATCH_CURSOR_KEY,7*24*60*60);
  const eligibleResult=await query(
    "SELECT e.provider_event_id,e.home_name,e.away_name,e.competition_id,e.scheduled_at,e.provider_payload,"+
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,"+
    "COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed "+
    "FROM sportsbook_v2_events e WHERE e.sport_id='sr:sport:1' "+
    "AND e.scheduled_at > now()+interval '5 minutes' "+
    "AND e.scheduled_at < now()+($1::int * interval '1 hour') "+
    "AND lower(e.event_status) IN ('not_started','scheduled') "+
    "AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE "+
    "AND NOT EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) "+
    "ORDER BY e.scheduled_at,e.provider_event_id",
    [lookaheadHours]
  );
  const eligibleFixtureCount=Number(eligibleResult.rowCount||0);
  const fixtureBatch=selectFixtureBatchPage(eligibleResult.rows,{limit,batchSequence});
  const preparationStartedAt=Date.now();

  let skipped=0,unpriceable=0,failed=0,eventStateChanged=0;
  let predictionSnapshotsInserted=0,predictionSnapshotsExisting=0;
  let baselineApplied=0,baselineMissing=0,coldStartShadowFixtures=0;
  let coldStartMarketsSkipped=0,uncalibratedHtMarketsSkipped=0;
  let adaptiveBlendMarkets=0,adaptiveBlendBpsTotal=0;
  const baselineModelBlendBps=safeInt("SPORTSBOOK_REGULAR_V1_MODEL_BLEND_BPS",1000,0,5000);
  const baselineByEvent=await loadRegularV1Baseline(
    fixtureBatch.map(event=>event.provider_event_id)
  );
  const marketTasks=[];
  const pairByEvent=new Map();
  const teamsById=new Map();
  for(const event of fixtureBatch){
    const pair=parseTeamPair(event);
    if(!pair){skipped++;continue;}
    pairByEvent.set(event.provider_event_id,pair);
    teamsById.set(pair.home.id,pair.home);
    teamsById.set(pair.away.id,pair.away);
  }
  const ratingsByTeam=await loadRatingsForTeams([...teamsById.values()]);
  for(const event of fixtureBatch){
    if(stopping)break;
    const pair=pairByEvent.get(event.provider_event_id);
    if(!pair)continue;
    const homeRating=ratingsByTeam.get(pair.home.id);
    const awayRating=ratingsByTeam.get(pair.away.id);
    if(!homeRating||!awayRating){skipped++;continue;}
    const ratings={
      homeRating:homeRating.eloRating,awayRating:awayRating.eloRating,
      homeMatches:homeRating.matchesPlayed,awayMatches:awayRating.matchesPlayed,
      homeGoalsFor:homeRating.goalsFor,homeGoalsAgainst:homeRating.goalsAgainst,
      awayGoalsFor:awayRating.goalsFor,awayGoalsAgainst:awayRating.goalsAgainst
    };
    const model=calculateSoccerFairMarkets(ratings);
    const eventBaselines=baselineByEvent.get(event.provider_event_id)||[];
    const mainMarkets=selectMainSoccerMarkets(model.markets);
    const kickoffAt=Date.parse(String(event.scheduled_at||""));
    if(!Number.isFinite(kickoffAt)||kickoffAt<=Date.now()){
      skipped++;
      continue;
    }
    const baselineForMarket=market=>eventBaselines.find(item=>
      item.marketCode===market.marketCode&&item.periodCode===market.periodCode&&
      Date.parse(String(item.validUntil||""))>Date.now()+30_000&&(
        market.lineValue==null
          ? item.lineValue==null
          : item.lineValue!=null&&Number.isFinite(Number(item.lineValue))&&
            Math.abs(Number(item.lineValue)-Number(market.lineValue))<1e-8
      )
    );
    const hasMarketSpecificBaseline=mainMarkets.some(market=>Boolean(baselineForMarket(market)));
    if(ratings.homeMatches<3&&ratings.awayMatches<3&&!hasMarketSpecificBaseline){
      coldStartShadowFixtures++;
    }
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      if(!baseline)baselineMissing++;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      if(!publishable){
        if(market.periodCode==="HT")uncalibratedHtMarketsSkipped++;
        else coldStartMarketsSkipped++;
        continue;
      }
      let selections=market.selections;
      const effectiveModelBlendBps=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      if(baseline){
        selections=blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveModelBlendBps
        }).map(item=>({
          selectionCode:item.selectionCode,
          fairProbability:item.fairProbability
        }));
        baselineApplied++;
        adaptiveBlendMarkets++;
        adaptiveBlendBpsTotal+=effectiveModelBlendBps;
      }
      const pricingEvidence=baseline?{
        source:baseline.source,
        sourceUpdatedAt:baseline.sourceUpdatedAt,
        validUntil:baseline.validUntil,
        providerMarketKeys:baseline.providerMarketKeys,
        bookCount:baseline.bookCount,
        modelBlendBps:effectiveModelBlendBps,
        configuredModelBlendBps:baselineModelBlendBps,
        modelSampleMatches:{home:ratings.homeMatches,away:ratings.awayMatches}
      }:null;
      marketTasks.push({eventId:event.provider_event_id,market:{...market,selections,pricingEvidence}});
    }
    const forecasts={};
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      const effectiveBlend=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      const selections=baseline
        ?blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveBlend
        }).map(item=>({selectionCode:item.selectionCode,fairProbability:item.fairProbability}))
        :market.selections;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      const key=[market.periodCode,market.marketCode,market.lineValue==null?"none":String(market.lineValue)].join(":");
      forecasts[key]={
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        lineValue:market.lineValue??null,
        forecastMethod:market.periodCode==="HT"
          ?(baseline?"REGULAR_V1_HT_BASELINE_ONLY":"FT_SCALE_0.45_UNCALIBRATED_SHADOW")
          :(baseline?(effectiveBlend===0?"REGULAR_V1_BASELINE_ONLY":"REGULAR_V1_INTERNAL_BLEND"):"INTERNAL_ELO_POISSON"),
        publicationStatus:publishable?"PUBLISHABLE":market.periodCode==="HT"
          ?"SHADOW_ONLY_UNCALIBRATED_HT":"SHADOW_ONLY_COLD_START",
        pricingEvidence:baseline?{
          source:baseline.source,
          sourceUpdatedAt:baseline.sourceUpdatedAt,
          validUntil:baseline.validUntil,
          providerMarketKeys:baseline.providerMarketKeys,
          modelBlendBps:effectiveBlend,
          configuredModelBlendBps:baselineModelBlendBps
        }:null,
        selections
      };
    }
    const snapshot=await query(`
      INSERT INTO sportsbook_internal_prediction_snapshots(
        provider_event_id,model_version,forecast_hash,competition_id,home_team_id,away_team_id,
        kickoff_at,expected_home_goals,expected_away_goals,
        home_elo_before,away_elo_before,home_matches_before,away_matches_before,forecasts
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
      ON CONFLICT(provider_event_id,model_version,forecast_hash) DO NOTHING
      RETURNING id
    `,[
      event.provider_event_id,MODEL_VERSION,
      createHash("sha256").update(JSON.stringify({
        providerEventId:event.provider_event_id,
        competitionId:event.competition_id||null,
        homeTeamId:pair.home.id,awayTeamId:pair.away.id,
        kickoffAt:event.scheduled_at,
        forecasts,
        expectedHomeGoals:model.expectedHomeGoals,
        expectedAwayGoals:model.expectedAwayGoals,
        homeElo:ratings.homeRating,awayElo:ratings.awayRating,
        homeMatches:ratings.homeMatches,awayMatches:ratings.awayMatches
      })).digest("hex"),
      event.competition_id||null,pair.home.id,pair.away.id,event.scheduled_at,
      model.expectedHomeGoals,model.expectedAwayGoals,
      ratings.homeRating,ratings.awayRating,ratings.homeMatches,ratings.awayMatches,
      JSON.stringify(forecasts)
    ]);
    if(snapshot.rowCount)predictionSnapshotsInserted++;
    else predictionSnapshotsExisting++;
  }

  const marketPreparationDurationMs=Date.now()-preparationStartedAt;
  // The shared Supabase session pool is intentionally capped at two connections.
  // Keep model publication bounded to the actual database pool budget.
  const publishConcurrency=safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2);
  const databasePublishStartedAt=Date.now();
  const outcomes=await mapWithConcurrency(marketTasks,publishConcurrency,async({eventId,market})=>{
    if(stopping)return {eventId,market,published:{skipped:true}};
    try{
      const published=await createInternalSportsbookMarket({
        actorType:"RISK_ENGINE",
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
  const databasePublishDurationMs=Date.now()-databasePublishStartedAt;

  let markets=0,selections=0;
  const publishedEvents=new Set();
  for(const outcome of outcomes){
    if(!outcome){skipped++;continue;}
    const {eventId,market}=outcome;
    if(outcome.error){
      const error=outcome.error;
      if(isExpectedPrematchTransition(error)){
        skipped++;eventStateChanged++;
        logger.info("Internal model market skipped: event left prematch state before publication",{
          eventId,marketCode:market.marketCode,
          periodCode:market.periodCode,lineValue:market.lineValue,code:error.code
        });
        continue;
      }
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
      const connectionTimeout=/timeout exceeded when trying to connect/i.test(String(error?.message||""));
      logger.warn("Internal model market publish rejected",{
        eventId,marketCode:market.marketCode,
        periodCode:market.periodCode,lineValue:market.lineValue,
        code:error?.code||"INTERNAL_MODEL_MARKET_PUBLISH_FAILED",
        errorName:String(error?.name||"Error").slice(0,80),
        errorMessage:sanitizeErrorMessage(error?.message),
        ...(connectionTimeout?{databasePool:{
          max:pool.options?.max??null,total:pool.totalCount,
          idle:pool.idleCount,waiting:pool.waitingCount
        }}:{})
      });
      continue;
    }
    if(outcome.published.skipped){skipped++;continue;}
    markets++;
    selections+=outcome.published.selections?.length||0;
    publishedEvents.add(eventId);
  }

  const marketCleanup=stopping
    ?{expectedMainMarkets:0,suspendedMarkets:0,suspendedSelections:0}
    :await suspendStaleModelMarkets(query,marketTasks,fixtureBatch.map(row=>row.provider_event_id));
  const {expectedMainMarkets,suspendedMarkets,suspendedSelections}=marketCleanup;
  const fixtureBatchTruncated=eligibleFixtureCount>fixtureBatch.length;
  return {
    fixtures:fixtureBatch.length,eligibleFixtures:eligibleFixtureCount,fixtureBatchTruncated,
    lookaheadHours,events:publishedEvents.size,markets,selections,skipped,
    unpriceable,failed,eventStateChanged,publishConcurrency,
    marketPreparationDurationMs,databasePublishDurationMs,
    durationMs:Date.now()-publishStartedAt,
    baselineApplied,baselineMissing,coldStartShadowFixtures,
    coldStartMarketsSkipped,uncalibratedHtMarketsSkipped,
    predictionSnapshotsInserted,predictionSnapshotsExisting,
    adaptiveBlendMarkets,adaptiveBlendBpsAverage:adaptiveBlendMarkets?Math.round(adaptiveBlendBpsTotal/adaptiveBlendMarkets):0,
    expectedMainMarkets,
    suspendedMarkets,suspendedSelections,
    baselineModelBlendBps,
    pricingSource:baselineApplied>0
      ?"gasterus-internal-model+regular-v1-fair-prior"
      :"gasterus-elo-poisson-internal",
    providerBaselineRequired:false,interrupted:stopping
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

function startLeaseRenewal(token){
  if(leaseTimer)clearInterval(leaseTimer);
  leaseTimer=setInterval(()=>{
    void redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token,String(LOCK_TTL_MS)]
    }).catch(error=>logger.warn("Internal model lease renewal failed",{code:error?.code||"INTERNAL_MODEL_LEASE_RENEWAL_FAILED"}));
  },60_000);
  leaseTimer.unref?.();
}

async function runCycle(){
  const cycleStartedAt=Date.now();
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
  startLeaseRenewal(token);
  try{
    const resultSync=await processVerifiedResults(safeInt("SPORTSBOOK_INTERNAL_MODEL_RESULTS_BATCH",200,1,1000));
    if(stopping)return {skipped:"shutdown",resultSync};
    const published=await publishMarkets({
      limit:safeInt("SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",100,1,100),
      marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
      expirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900),
      lookaheadHours:safeInt("SPORTSBOOK_INTERNAL_MODEL_LOOKAHEAD_HOURS",12,1,72)
    });
    if(stopping)return {skipped:"shutdown",resultSync,published};
    const status={
      healthy:published.failed===0&&published.unpriceable===0,
      startedAt:new Date(cycleStartedAt).toISOString(),
      completedAt:new Date().toISOString(),
      durationMs:Date.now()-cycleStartedAt,
      resultSync,published
    };
    latestCycleStatus=status;
    await refreshHeartbeat();
    return status;
  }finally{
    if(leaseTimer){clearInterval(leaseTimer);leaseTimer=null;}
    cycleInProgress=false;
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
    await refreshHeartbeat().catch(error=>logger.warn("Internal model heartbeat refresh failed",{code:error?.code||"INTERNAL_MODEL_HEARTBEAT_FAILED"}));
  }
}

async function main(){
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
    providerBaselineRequired:false,
    marketPublicationPolicy:"REGULAR_V1_BASELINE_OR_BOTH_TEAMS_3_PLUS_MATCHES",
    htModelPolicy:"REGULAR_V1_BASELINE_ONLY_UNTIL_INDEPENDENT_CALIBRATION"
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

            AND processed.home_team_id IS DISTINCT FROM competitor->>'id'
        ) OR
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(e.provider_payload->'sport_event'->'competitors')='array'
              THEN e.provider_payload->'sport_event'->'competitors'
              ELSE '[]'::jsonb END
          ) competitor
          WHERE lower(competitor->>'qualifier')='away'
            AND competitor->>'id' ~ '^sr:competitor:[0-9]+
    ORDER BY e.scheduled_at ASC,e.provider_event_id ASC
    LIMIT $1
  `,[limit]);
  let processed=0,skipped=0,removed=0;
  for(const row of candidates.rows){
    if(stopping)break;
    const pair=parseTeamPair(row);
    if(!pair){
      const deleted=await tx(client=>client.query(
        "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
        [row.provider_event_id]
      ));
      if(deleted.rowCount)removed++;
      skipped++;
      continue;
    }
    const changed=await tx(async client=>{
      const current=await client.query(`
        SELECT e.provider_payload,r.result_source,r.verified,r.event_status,
               r.home_score,r.away_score,r.provider_payload AS result_payload
        FROM sportsbook_v2_events e
        JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
        WHERE e.provider_event_id=$1
        FOR UPDATE OF e,r
      `,[row.provider_event_id]);
      if(!current.rowCount)return false;
      const latest=current.rows[0];
      if(!isEligibleModelResult({
        ...latest,
        provider_payload:latest.result_payload
      }))return false;
      const latestPair=parseTeamPair({provider_payload:latest.provider_payload});
      if(!latestPair){
        const deleted=await client.query(
          "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
          [row.provider_event_id]
        );
        return {updated:false,removed:deleted.rowCount>0};
      }
      await ensureRating(client,latestPair.home);
      await ensureRating(client,latestPair.away);
      const result=await client.query(`
        INSERT INTO sportsbook_internal_model_results(
          provider_event_id,home_team_id,away_team_id,home_score,away_score,
          home_elo_before,away_elo_before
        ) VALUES($1,$2,$3,$4,$5,1500,1500)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          home_team_id=EXCLUDED.home_team_id,
          away_team_id=EXCLUDED.away_team_id,
          home_score=EXCLUDED.home_score,
          away_score=EXCLUDED.away_score,
          processed_at=now()
        WHERE sportsbook_internal_model_results.home_team_id IS DISTINCT FROM EXCLUDED.home_team_id
           OR sportsbook_internal_model_results.away_team_id IS DISTINCT FROM EXCLUDED.away_team_id
           OR sportsbook_internal_model_results.home_score IS DISTINCT FROM EXCLUDED.home_score
           OR sportsbook_internal_model_results.away_score IS DISTINCT FROM EXCLUDED.away_score
        RETURNING provider_event_id
      `,[
        row.provider_event_id,latestPair.home.id,latestPair.away.id,
        Number(latest.home_score),Number(latest.away_score)
      ]);
      return {updated:result.rowCount>0,removed:false};
    });
    if(changed.updated)processed++;
    else if(changed.removed)removed++;
    else skipped++;
  }

  const invalid=await query(`
    SELECT mr.provider_event_id
    FROM sportsbook_internal_model_results mr
    LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=mr.provider_event_id
    WHERE r.provider_event_id IS NULL
       OR r.result_source IS DISTINCT FROM 'sportradar-soccer-v4'
       OR r.verified IS DISTINCT FROM TRUE
       OR lower(COALESCE(r.event_status,''))<>'closed'
       OR r.home_score IS NULL OR r.away_score IS NULL
       OR COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')<>'NORMAL_TIME'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')='true'
  `);
  if(invalid.rowCount){
    const removedRows=await tx(client=>client.query(`
      DELETE FROM sportsbook_internal_model_results mr
      WHERE mr.provider_event_id=ANY($1::text[])
        AND NOT EXISTS(
          SELECT 1 FROM sportsbook_v2_event_results r
          WHERE r.provider_event_id=mr.provider_event_id
            AND r.result_source='sportradar-soccer-v4'
            AND r.verified=TRUE AND lower(r.event_status)='closed'
            AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
            AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
        )
      RETURNING mr.provider_event_id
    `,[invalid.rows.map(row=>row.provider_event_id)]));
    removed+=removedRows.rowCount;
  }

  const replayed=processed||removed?await rebuildInternalModelRatings():0;
  return {candidates:candidates.rowCount,processed,removed,skipped,replayed};
}
async function loadRatingsForTeams(teams){
  const uniqueTeams=[...new Map(teams.map(team=>[team.id,team])).values()];
  if(!uniqueTeams.length)return new Map();
  const teamIds=uniqueTeams.map(team=>team.id);
  const teamNames=uniqueTeams.map(team=>team.name);
  await tx(async client=>{
    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(team_id,team_name)
      SELECT team_id,team_name
      FROM unnest($1::text[],$2::text[]) AS team_rows(team_id,team_name)
      ON CONFLICT(team_id) DO UPDATE SET team_name=EXCLUDED.team_name
    `,[teamIds,teamNames]);
  });
  const result=await query(`
    SELECT team_id,elo_rating::text,matches_played,goals_for,goals_against
    FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])
  `,[teamIds]);
  return new Map(result.rows.map(row=>[row.team_id,{
    eloRating:Number(row.elo_rating),
    matchesPlayed:Number(row.matches_played),
    goalsFor:Number(row.goals_for),
    goalsAgainst:Number(row.goals_against)
  }]));
}

const FIXTURE_BATCH_CURSOR_KEY="sportsbook:internal-model:fixture-batch:v1";

async function publishMarkets({limit=100,marginBps=500,expirySeconds=900,lookaheadHours=12}={}){
  const publishStartedAt=Date.now();
  if(stopping)return {
    fixtures:0,eligibleFixtures:0,fixtureBatchTruncated:false,lookaheadHours,
    events:0,markets:0,selections:0,skipped:0,unpriceable:0,failed:0,eventStateChanged:0,
    marketPreparationDurationMs:0,databasePublishDurationMs:0,durationMs:Date.now()-publishStartedAt,
    publishConcurrency:safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2),
    pricingSource:"gasterus-elo-poisson-internal",providerBaselineRequired:false,interrupted:true
  };
  const batchSequence=Number(await redis.incr(FIXTURE_BATCH_CURSOR_KEY));
  if(batchSequence===1)await redis.expire(FIXTURE_BATCH_CURSOR_KEY,7*24*60*60);
  const eligibleResult=await query(
    "SELECT e.provider_event_id,e.home_name,e.away_name,e.competition_id,e.scheduled_at,e.provider_payload,"+
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,"+
    "COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed "+
    "FROM sportsbook_v2_events e WHERE e.sport_id='sr:sport:1' "+
    "AND e.scheduled_at > now()+interval '5 minutes' "+
    "AND e.scheduled_at < now()+($1::int * interval '1 hour') "+
    "AND lower(e.event_status) IN ('not_started','scheduled') "+
    "AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE "+
    "AND NOT EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) "+
    "ORDER BY e.scheduled_at,e.provider_event_id",
    [lookaheadHours]
  );
  const eligibleFixtureCount=Number(eligibleResult.rowCount||0);
  const fixtureBatch=selectFixtureBatchPage(eligibleResult.rows,{limit,batchSequence});
  const preparationStartedAt=Date.now();

  let skipped=0,unpriceable=0,failed=0,eventStateChanged=0;
  let predictionSnapshotsInserted=0,predictionSnapshotsExisting=0;
  let baselineApplied=0,baselineMissing=0,coldStartShadowFixtures=0;
  let coldStartMarketsSkipped=0,uncalibratedHtMarketsSkipped=0;
  let adaptiveBlendMarkets=0,adaptiveBlendBpsTotal=0;
  const baselineModelBlendBps=safeInt("SPORTSBOOK_REGULAR_V1_MODEL_BLEND_BPS",1000,0,5000);
  const baselineByEvent=await loadRegularV1Baseline(
    fixtureBatch.map(event=>event.provider_event_id)
  );
  const marketTasks=[];
  const pairByEvent=new Map();
  const teamsById=new Map();
  for(const event of fixtureBatch){
    const pair=parseTeamPair(event);
    if(!pair){skipped++;continue;}
    pairByEvent.set(event.provider_event_id,pair);
    teamsById.set(pair.home.id,pair.home);
    teamsById.set(pair.away.id,pair.away);
  }
  const ratingsByTeam=await loadRatingsForTeams([...teamsById.values()]);
  for(const event of fixtureBatch){
    if(stopping)break;
    const pair=pairByEvent.get(event.provider_event_id);
    if(!pair)continue;
    const homeRating=ratingsByTeam.get(pair.home.id);
    const awayRating=ratingsByTeam.get(pair.away.id);
    if(!homeRating||!awayRating){skipped++;continue;}
    const ratings={
      homeRating:homeRating.eloRating,awayRating:awayRating.eloRating,
      homeMatches:homeRating.matchesPlayed,awayMatches:awayRating.matchesPlayed,
      homeGoalsFor:homeRating.goalsFor,homeGoalsAgainst:homeRating.goalsAgainst,
      awayGoalsFor:awayRating.goalsFor,awayGoalsAgainst:awayRating.goalsAgainst
    };
    const model=calculateSoccerFairMarkets(ratings);
    const eventBaselines=baselineByEvent.get(event.provider_event_id)||[];
    const mainMarkets=selectMainSoccerMarkets(model.markets);
    const kickoffAt=Date.parse(String(event.scheduled_at||""));
    if(!Number.isFinite(kickoffAt)||kickoffAt<=Date.now()){
      skipped++;
      continue;
    }
    const baselineForMarket=market=>eventBaselines.find(item=>
      item.marketCode===market.marketCode&&item.periodCode===market.periodCode&&
      Date.parse(String(item.validUntil||""))>Date.now()+30_000&&(
        market.lineValue==null
          ? item.lineValue==null
          : item.lineValue!=null&&Number.isFinite(Number(item.lineValue))&&
            Math.abs(Number(item.lineValue)-Number(market.lineValue))<1e-8
      )
    );
    const hasMarketSpecificBaseline=mainMarkets.some(market=>Boolean(baselineForMarket(market)));
    if(ratings.homeMatches<3&&ratings.awayMatches<3&&!hasMarketSpecificBaseline){
      coldStartShadowFixtures++;
    }
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      if(!baseline)baselineMissing++;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      if(!publishable){
        if(market.periodCode==="HT")uncalibratedHtMarketsSkipped++;
        else coldStartMarketsSkipped++;
        continue;
      }
      let selections=market.selections;
      const effectiveModelBlendBps=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      if(baseline){
        selections=blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveModelBlendBps
        }).map(item=>({
          selectionCode:item.selectionCode,
          fairProbability:item.fairProbability
        }));
        baselineApplied++;
        adaptiveBlendMarkets++;
        adaptiveBlendBpsTotal+=effectiveModelBlendBps;
      }
      const pricingEvidence=baseline?{
        source:baseline.source,
        sourceUpdatedAt:baseline.sourceUpdatedAt,
        validUntil:baseline.validUntil,
        providerMarketKeys:baseline.providerMarketKeys,
        bookCount:baseline.bookCount,
        modelBlendBps:effectiveModelBlendBps,
        configuredModelBlendBps:baselineModelBlendBps,
        modelSampleMatches:{home:ratings.homeMatches,away:ratings.awayMatches}
      }:null;
      marketTasks.push({eventId:event.provider_event_id,market:{...market,selections,pricingEvidence}});
    }
    const forecasts={};
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      const effectiveBlend=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      const selections=baseline
        ?blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveBlend
        }).map(item=>({selectionCode:item.selectionCode,fairProbability:item.fairProbability}))
        :market.selections;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      const key=[market.periodCode,market.marketCode,market.lineValue==null?"none":String(market.lineValue)].join(":");
      forecasts[key]={
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        lineValue:market.lineValue??null,
        forecastMethod:market.periodCode==="HT"
          ?(baseline?"REGULAR_V1_HT_BASELINE_ONLY":"FT_SCALE_0.45_UNCALIBRATED_SHADOW")
          :(baseline?(effectiveBlend===0?"REGULAR_V1_BASELINE_ONLY":"REGULAR_V1_INTERNAL_BLEND"):"INTERNAL_ELO_POISSON"),
        publicationStatus:publishable?"PUBLISHABLE":market.periodCode==="HT"
          ?"SHADOW_ONLY_UNCALIBRATED_HT":"SHADOW_ONLY_COLD_START",
        pricingEvidence:baseline?{
          source:baseline.source,
          sourceUpdatedAt:baseline.sourceUpdatedAt,
          validUntil:baseline.validUntil,
          providerMarketKeys:baseline.providerMarketKeys,
          modelBlendBps:effectiveBlend,
          configuredModelBlendBps:baselineModelBlendBps
        }:null,
        selections
      };
    }
    const snapshot=await query(`
      INSERT INTO sportsbook_internal_prediction_snapshots(
        provider_event_id,model_version,forecast_hash,competition_id,home_team_id,away_team_id,
        kickoff_at,expected_home_goals,expected_away_goals,
        home_elo_before,away_elo_before,home_matches_before,away_matches_before,forecasts
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
      ON CONFLICT(provider_event_id,model_version,forecast_hash) DO NOTHING
      RETURNING id
    `,[
      event.provider_event_id,MODEL_VERSION,
      createHash("sha256").update(JSON.stringify({
        providerEventId:event.provider_event_id,
        competitionId:event.competition_id||null,
        homeTeamId:pair.home.id,awayTeamId:pair.away.id,
        kickoffAt:event.scheduled_at,
        forecasts,
        expectedHomeGoals:model.expectedHomeGoals,
        expectedAwayGoals:model.expectedAwayGoals,
        homeElo:ratings.homeRating,awayElo:ratings.awayRating,
        homeMatches:ratings.homeMatches,awayMatches:ratings.awayMatches
      })).digest("hex"),
      event.competition_id||null,pair.home.id,pair.away.id,event.scheduled_at,
      model.expectedHomeGoals,model.expectedAwayGoals,
      ratings.homeRating,ratings.awayRating,ratings.homeMatches,ratings.awayMatches,
      JSON.stringify(forecasts)
    ]);
    if(snapshot.rowCount)predictionSnapshotsInserted++;
    else predictionSnapshotsExisting++;
  }

  const marketPreparationDurationMs=Date.now()-preparationStartedAt;
  // The shared Supabase session pool is intentionally capped at two connections.
  // Keep model publication bounded to the actual database pool budget.
  const publishConcurrency=safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2);
  const databasePublishStartedAt=Date.now();
  const outcomes=await mapWithConcurrency(marketTasks,publishConcurrency,async({eventId,market})=>{
    if(stopping)return {eventId,market,published:{skipped:true}};
    try{
      const published=await createInternalSportsbookMarket({
        actorType:"RISK_ENGINE",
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
  const databasePublishDurationMs=Date.now()-databasePublishStartedAt;

  let markets=0,selections=0;
  const publishedEvents=new Set();
  for(const outcome of outcomes){
    if(!outcome){skipped++;continue;}
    const {eventId,market}=outcome;
    if(outcome.error){
      const error=outcome.error;
      if(isExpectedPrematchTransition(error)){
        skipped++;eventStateChanged++;
        logger.info("Internal model market skipped: event left prematch state before publication",{
          eventId,marketCode:market.marketCode,
          periodCode:market.periodCode,lineValue:market.lineValue,code:error.code
        });
        continue;
      }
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
      const connectionTimeout=/timeout exceeded when trying to connect/i.test(String(error?.message||""));
      logger.warn("Internal model market publish rejected",{
        eventId,marketCode:market.marketCode,
        periodCode:market.periodCode,lineValue:market.lineValue,
        code:error?.code||"INTERNAL_MODEL_MARKET_PUBLISH_FAILED",
        errorName:String(error?.name||"Error").slice(0,80),
        errorMessage:sanitizeErrorMessage(error?.message),
        ...(connectionTimeout?{databasePool:{
          max:pool.options?.max??null,total:pool.totalCount,
          idle:pool.idleCount,waiting:pool.waitingCount
        }}:{})
      });
      continue;
    }
    if(outcome.published.skipped){skipped++;continue;}
    markets++;
    selections+=outcome.published.selections?.length||0;
    publishedEvents.add(eventId);
  }

  const marketCleanup=stopping
    ?{expectedMainMarkets:0,suspendedMarkets:0,suspendedSelections:0}
    :await suspendStaleModelMarkets(query,marketTasks,fixtureBatch.map(row=>row.provider_event_id));
  const {expectedMainMarkets,suspendedMarkets,suspendedSelections}=marketCleanup;
  const fixtureBatchTruncated=eligibleFixtureCount>fixtureBatch.length;
  return {
    fixtures:fixtureBatch.length,eligibleFixtures:eligibleFixtureCount,fixtureBatchTruncated,
    lookaheadHours,events:publishedEvents.size,markets,selections,skipped,
    unpriceable,failed,eventStateChanged,publishConcurrency,
    marketPreparationDurationMs,databasePublishDurationMs,
    durationMs:Date.now()-publishStartedAt,
    baselineApplied,baselineMissing,coldStartShadowFixtures,
    coldStartMarketsSkipped,uncalibratedHtMarketsSkipped,
    predictionSnapshotsInserted,predictionSnapshotsExisting,
    adaptiveBlendMarkets,adaptiveBlendBpsAverage:adaptiveBlendMarkets?Math.round(adaptiveBlendBpsTotal/adaptiveBlendMarkets):0,
    expectedMainMarkets,
    suspendedMarkets,suspendedSelections,
    baselineModelBlendBps,
    pricingSource:baselineApplied>0
      ?"gasterus-internal-model+regular-v1-fair-prior"
      :"gasterus-elo-poisson-internal",
    providerBaselineRequired:false,interrupted:stopping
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

function startLeaseRenewal(token){
  if(leaseTimer)clearInterval(leaseTimer);
  leaseTimer=setInterval(()=>{
    void redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token,String(LOCK_TTL_MS)]
    }).catch(error=>logger.warn("Internal model lease renewal failed",{code:error?.code||"INTERNAL_MODEL_LEASE_RENEWAL_FAILED"}));
  },60_000);
  leaseTimer.unref?.();
}

async function runCycle(){
  const cycleStartedAt=Date.now();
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
  startLeaseRenewal(token);
  try{
    const resultSync=await processVerifiedResults(safeInt("SPORTSBOOK_INTERNAL_MODEL_RESULTS_BATCH",200,1,1000));
    if(stopping)return {skipped:"shutdown",resultSync};
    const published=await publishMarkets({
      limit:safeInt("SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",100,1,100),
      marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
      expirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900),
      lookaheadHours:safeInt("SPORTSBOOK_INTERNAL_MODEL_LOOKAHEAD_HOURS",12,1,72)
    });
    if(stopping)return {skipped:"shutdown",resultSync,published};
    const status={
      healthy:published.failed===0&&published.unpriceable===0,
      startedAt:new Date(cycleStartedAt).toISOString(),
      completedAt:new Date().toISOString(),
      durationMs:Date.now()-cycleStartedAt,
      resultSync,published
    };
    latestCycleStatus=status;
    await refreshHeartbeat();
    return status;
  }finally{
    if(leaseTimer){clearInterval(leaseTimer);leaseTimer=null;}
    cycleInProgress=false;
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
    await refreshHeartbeat().catch(error=>logger.warn("Internal model heartbeat refresh failed",{code:error?.code||"INTERNAL_MODEL_HEARTBEAT_FAILED"}));
  }
}

async function main(){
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
    providerBaselineRequired:false,
    marketPublicationPolicy:"REGULAR_V1_BASELINE_OR_BOTH_TEAMS_3_PLUS_MATCHES",
    htModelPolicy:"REGULAR_V1_BASELINE_ONLY_UNTIL_INDEPENDENT_CALIBRATION"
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

            AND processed.away_team_id IS DISTINCT FROM competitor->>'id'
        ) OR
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(e.provider_payload->'sport_event'->'competitors')='array'
              THEN e.provider_payload->'sport_event'->'competitors'
              ELSE '[]'::jsonb END
          ) competitor
          JOIN sportsbook_internal_team_ratings rating
            ON rating.team_id=processed.home_team_id
          WHERE lower(competitor->>'qualifier')='home'
            AND left(competitor->>'name',180) IS DISTINCT FROM rating.team_name
        ) OR
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(e.provider_payload->'sport_event'->'competitors')='array'
              THEN e.provider_payload->'sport_event'->'competitors'
              ELSE '[]'::jsonb END
          ) competitor
          JOIN sportsbook_internal_team_ratings rating
            ON rating.team_id=processed.away_team_id
          WHERE lower(competitor->>'qualifier')='away'
            AND left(competitor->>'name',180) IS DISTINCT FROM rating.team_name
        )
      )
    ORDER BY e.scheduled_at ASC,e.provider_event_id ASC
    LIMIT $1
  `,[limit]);
  let processed=0,skipped=0,removed=0;
  for(const row of candidates.rows){
    if(stopping)break;
    const pair=parseTeamPair(row);
    if(!pair){
      const deleted=await tx(client=>client.query(
        "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
        [row.provider_event_id]
      ));
      if(deleted.rowCount)removed++;
      skipped++;
      continue;
    }
    const changed=await tx(async client=>{
      const current=await client.query(`
        SELECT e.provider_payload,r.result_source,r.verified,r.event_status,
               r.home_score,r.away_score,r.provider_payload AS result_payload
        FROM sportsbook_v2_events e
        JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
        WHERE e.provider_event_id=$1
        FOR UPDATE OF e,r
      `,[row.provider_event_id]);
      if(!current.rowCount)return false;
      const latest=current.rows[0];
      if(!isEligibleModelResult({
        ...latest,
        provider_payload:latest.result_payload
      }))return false;
      const latestPair=parseTeamPair({provider_payload:latest.provider_payload});
      if(!latestPair){
        const deleted=await client.query(
          "DELETE FROM sportsbook_internal_model_results WHERE provider_event_id=$1 RETURNING provider_event_id",
          [row.provider_event_id]
        );
        return {updated:false,removed:deleted.rowCount>0};
      }
      await ensureRating(client,latestPair.home);
      await ensureRating(client,latestPair.away);
      const result=await client.query(`
        INSERT INTO sportsbook_internal_model_results(
          provider_event_id,home_team_id,away_team_id,home_score,away_score,
          home_elo_before,away_elo_before
        ) VALUES($1,$2,$3,$4,$5,1500,1500)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          home_team_id=EXCLUDED.home_team_id,
          away_team_id=EXCLUDED.away_team_id,
          home_score=EXCLUDED.home_score,
          away_score=EXCLUDED.away_score,
          processed_at=now()
        WHERE sportsbook_internal_model_results.home_team_id IS DISTINCT FROM EXCLUDED.home_team_id
           OR sportsbook_internal_model_results.away_team_id IS DISTINCT FROM EXCLUDED.away_team_id
           OR sportsbook_internal_model_results.home_score IS DISTINCT FROM EXCLUDED.home_score
           OR sportsbook_internal_model_results.away_score IS DISTINCT FROM EXCLUDED.away_score
        RETURNING provider_event_id
      `,[
        row.provider_event_id,latestPair.home.id,latestPair.away.id,
        Number(latest.home_score),Number(latest.away_score)
      ]);
      return {updated:result.rowCount>0,removed:false};
    });
    if(changed.updated)processed++;
    else if(changed.removed)removed++;
    else skipped++;
  }

  const invalid=await query(`
    SELECT mr.provider_event_id
    FROM sportsbook_internal_model_results mr
    LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=mr.provider_event_id
    WHERE r.provider_event_id IS NULL
       OR r.result_source IS DISTINCT FROM 'sportradar-soccer-v4'
       OR r.verified IS DISTINCT FROM TRUE
       OR lower(COALESCE(r.event_status,''))<>'closed'
       OR r.home_score IS NULL OR r.away_score IS NULL
       OR COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')<>'NORMAL_TIME'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')='true'
       OR COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')='true'
  `);
  if(invalid.rowCount){
    const removedRows=await tx(client=>client.query(`
      DELETE FROM sportsbook_internal_model_results mr
      WHERE mr.provider_event_id=ANY($1::text[])
        AND NOT EXISTS(
          SELECT 1 FROM sportsbook_v2_event_results r
          WHERE r.provider_event_id=mr.provider_event_id
            AND r.result_source='sportradar-soccer-v4'
            AND r.verified=TRUE AND lower(r.event_status)='closed'
            AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
            AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
            AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
        )
      RETURNING mr.provider_event_id
    `,[invalid.rows.map(row=>row.provider_event_id)]));
    removed+=removedRows.rowCount;
  }

  const replayed=processed||removed?await rebuildInternalModelRatings():0;
  return {candidates:candidates.rowCount,processed,removed,skipped,replayed};
}
async function loadRatingsForTeams(teams){
  const uniqueTeams=[...new Map(teams.map(team=>[team.id,team])).values()];
  if(!uniqueTeams.length)return new Map();
  const teamIds=uniqueTeams.map(team=>team.id);
  const teamNames=uniqueTeams.map(team=>team.name);
  await tx(async client=>{
    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(team_id,team_name)
      SELECT team_id,team_name
      FROM unnest($1::text[],$2::text[]) AS team_rows(team_id,team_name)
      ON CONFLICT(team_id) DO UPDATE SET team_name=EXCLUDED.team_name
    `,[teamIds,teamNames]);
  });
  const result=await query(`
    SELECT team_id,elo_rating::text,matches_played,goals_for,goals_against
    FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])
  `,[teamIds]);
  return new Map(result.rows.map(row=>[row.team_id,{
    eloRating:Number(row.elo_rating),
    matchesPlayed:Number(row.matches_played),
    goalsFor:Number(row.goals_for),
    goalsAgainst:Number(row.goals_against)
  }]));
}

const FIXTURE_BATCH_CURSOR_KEY="sportsbook:internal-model:fixture-batch:v1";

async function publishMarkets({limit=100,marginBps=500,expirySeconds=900,lookaheadHours=12}={}){
  const publishStartedAt=Date.now();
  if(stopping)return {
    fixtures:0,eligibleFixtures:0,fixtureBatchTruncated:false,lookaheadHours,
    events:0,markets:0,selections:0,skipped:0,unpriceable:0,failed:0,eventStateChanged:0,
    marketPreparationDurationMs:0,databasePublishDurationMs:0,durationMs:Date.now()-publishStartedAt,
    publishConcurrency:safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2),
    pricingSource:"gasterus-elo-poisson-internal",providerBaselineRequired:false,interrupted:true
  };
  const batchSequence=Number(await redis.incr(FIXTURE_BATCH_CURSOR_KEY));
  if(batchSequence===1)await redis.expire(FIXTURE_BATCH_CURSOR_KEY,7*24*60*60);
  const eligibleResult=await query(
    "SELECT e.provider_event_id,e.home_name,e.away_name,e.competition_id,e.scheduled_at,e.provider_payload,"+
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,"+
    "COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed "+
    "FROM sportsbook_v2_events e WHERE e.sport_id='sr:sport:1' "+
    "AND e.scheduled_at > now()+interval '5 minutes' "+
    "AND e.scheduled_at < now()+($1::int * interval '1 hour') "+
    "AND lower(e.event_status) IN ('not_started','scheduled') "+
    "AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE "+
    "AND NOT EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) "+
    "ORDER BY e.scheduled_at,e.provider_event_id",
    [lookaheadHours]
  );
  const eligibleFixtureCount=Number(eligibleResult.rowCount||0);
  const fixtureBatch=selectFixtureBatchPage(eligibleResult.rows,{limit,batchSequence});
  const preparationStartedAt=Date.now();

  let skipped=0,unpriceable=0,failed=0,eventStateChanged=0;
  let predictionSnapshotsInserted=0,predictionSnapshotsExisting=0;
  let baselineApplied=0,baselineMissing=0,coldStartShadowFixtures=0;
  let coldStartMarketsSkipped=0,uncalibratedHtMarketsSkipped=0;
  let adaptiveBlendMarkets=0,adaptiveBlendBpsTotal=0;
  const baselineModelBlendBps=safeInt("SPORTSBOOK_REGULAR_V1_MODEL_BLEND_BPS",1000,0,5000);
  const baselineByEvent=await loadRegularV1Baseline(
    fixtureBatch.map(event=>event.provider_event_id)
  );
  const marketTasks=[];
  const pairByEvent=new Map();
  const teamsById=new Map();
  for(const event of fixtureBatch){
    const pair=parseTeamPair(event);
    if(!pair){skipped++;continue;}
    pairByEvent.set(event.provider_event_id,pair);
    teamsById.set(pair.home.id,pair.home);
    teamsById.set(pair.away.id,pair.away);
  }
  const ratingsByTeam=await loadRatingsForTeams([...teamsById.values()]);
  for(const event of fixtureBatch){
    if(stopping)break;
    const pair=pairByEvent.get(event.provider_event_id);
    if(!pair)continue;
    const homeRating=ratingsByTeam.get(pair.home.id);
    const awayRating=ratingsByTeam.get(pair.away.id);
    if(!homeRating||!awayRating){skipped++;continue;}
    const ratings={
      homeRating:homeRating.eloRating,awayRating:awayRating.eloRating,
      homeMatches:homeRating.matchesPlayed,awayMatches:awayRating.matchesPlayed,
      homeGoalsFor:homeRating.goalsFor,homeGoalsAgainst:homeRating.goalsAgainst,
      awayGoalsFor:awayRating.goalsFor,awayGoalsAgainst:awayRating.goalsAgainst
    };
    const model=calculateSoccerFairMarkets(ratings);
    const eventBaselines=baselineByEvent.get(event.provider_event_id)||[];
    const mainMarkets=selectMainSoccerMarkets(model.markets);
    const kickoffAt=Date.parse(String(event.scheduled_at||""));
    if(!Number.isFinite(kickoffAt)||kickoffAt<=Date.now()){
      skipped++;
      continue;
    }
    const baselineForMarket=market=>eventBaselines.find(item=>
      item.marketCode===market.marketCode&&item.periodCode===market.periodCode&&
      Date.parse(String(item.validUntil||""))>Date.now()+30_000&&(
        market.lineValue==null
          ? item.lineValue==null
          : item.lineValue!=null&&Number.isFinite(Number(item.lineValue))&&
            Math.abs(Number(item.lineValue)-Number(market.lineValue))<1e-8
      )
    );
    const hasMarketSpecificBaseline=mainMarkets.some(market=>Boolean(baselineForMarket(market)));
    if(ratings.homeMatches<3&&ratings.awayMatches<3&&!hasMarketSpecificBaseline){
      coldStartShadowFixtures++;
    }
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      if(!baseline)baselineMissing++;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      if(!publishable){
        if(market.periodCode==="HT")uncalibratedHtMarketsSkipped++;
        else coldStartMarketsSkipped++;
        continue;
      }
      let selections=market.selections;
      const effectiveModelBlendBps=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      if(baseline){
        selections=blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveModelBlendBps
        }).map(item=>({
          selectionCode:item.selectionCode,
          fairProbability:item.fairProbability
        }));
        baselineApplied++;
        adaptiveBlendMarkets++;
        adaptiveBlendBpsTotal+=effectiveModelBlendBps;
      }
      const pricingEvidence=baseline?{
        source:baseline.source,
        sourceUpdatedAt:baseline.sourceUpdatedAt,
        validUntil:baseline.validUntil,
        providerMarketKeys:baseline.providerMarketKeys,
        bookCount:baseline.bookCount,
        modelBlendBps:effectiveModelBlendBps,
        configuredModelBlendBps:baselineModelBlendBps,
        modelSampleMatches:{home:ratings.homeMatches,away:ratings.awayMatches}
      }:null;
      marketTasks.push({eventId:event.provider_event_id,market:{...market,selections,pricingEvidence}});
    }
    const forecasts={};
    for(const market of mainMarkets){
      const baseline=baselineForMarket(market);
      const effectiveBlend=baseline&&market.periodCode==="FT"
        ?calculateAdaptiveModelBlendBps({
          baseBlendBps:baselineModelBlendBps,
          homeMatches:ratings.homeMatches,
          awayMatches:ratings.awayMatches
        })
        :0;
      const selections=baseline
        ?blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:market.selections,
          modelBlendBps:effectiveBlend
        }).map(item=>({selectionCode:item.selectionCode,fairProbability:item.fairProbability}))
        :market.selections;
      const publishable=shouldPublishInternalSoccerMarket({
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        hasBaseline:Boolean(baseline),
        homeMatches:ratings.homeMatches,
        awayMatches:ratings.awayMatches
      });
      const key=[market.periodCode,market.marketCode,market.lineValue==null?"none":String(market.lineValue)].join(":");
      forecasts[key]={
        periodCode:market.periodCode,
        marketCode:market.marketCode,
        lineValue:market.lineValue??null,
        forecastMethod:market.periodCode==="HT"
          ?(baseline?"REGULAR_V1_HT_BASELINE_ONLY":"FT_SCALE_0.45_UNCALIBRATED_SHADOW")
          :(baseline?(effectiveBlend===0?"REGULAR_V1_BASELINE_ONLY":"REGULAR_V1_INTERNAL_BLEND"):"INTERNAL_ELO_POISSON"),
        publicationStatus:publishable?"PUBLISHABLE":market.periodCode==="HT"
          ?"SHADOW_ONLY_UNCALIBRATED_HT":"SHADOW_ONLY_COLD_START",
        pricingEvidence:baseline?{
          source:baseline.source,
          sourceUpdatedAt:baseline.sourceUpdatedAt,
          validUntil:baseline.validUntil,
          providerMarketKeys:baseline.providerMarketKeys,
          modelBlendBps:effectiveBlend,
          configuredModelBlendBps:baselineModelBlendBps
        }:null,
        selections
      };
    }
    const snapshot=await query(`
      INSERT INTO sportsbook_internal_prediction_snapshots(
        provider_event_id,model_version,forecast_hash,competition_id,home_team_id,away_team_id,
        kickoff_at,expected_home_goals,expected_away_goals,
        home_elo_before,away_elo_before,home_matches_before,away_matches_before,forecasts
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
      ON CONFLICT(provider_event_id,model_version,forecast_hash) DO NOTHING
      RETURNING id
    `,[
      event.provider_event_id,MODEL_VERSION,
      createHash("sha256").update(JSON.stringify({
        providerEventId:event.provider_event_id,
        competitionId:event.competition_id||null,
        homeTeamId:pair.home.id,awayTeamId:pair.away.id,
        kickoffAt:event.scheduled_at,
        forecasts,
        expectedHomeGoals:model.expectedHomeGoals,
        expectedAwayGoals:model.expectedAwayGoals,
        homeElo:ratings.homeRating,awayElo:ratings.awayRating,
        homeMatches:ratings.homeMatches,awayMatches:ratings.awayMatches
      })).digest("hex"),
      event.competition_id||null,pair.home.id,pair.away.id,event.scheduled_at,
      model.expectedHomeGoals,model.expectedAwayGoals,
      ratings.homeRating,ratings.awayRating,ratings.homeMatches,ratings.awayMatches,
      JSON.stringify(forecasts)
    ]);
    if(snapshot.rowCount)predictionSnapshotsInserted++;
    else predictionSnapshotsExisting++;
  }

  const marketPreparationDurationMs=Date.now()-preparationStartedAt;
  // The shared Supabase session pool is intentionally capped at two connections.
  // Keep model publication bounded to the actual database pool budget.
  const publishConcurrency=safeInt("SPORTSBOOK_INTERNAL_MODEL_PUBLISH_CONCURRENCY",2,1,2);
  const databasePublishStartedAt=Date.now();
  const outcomes=await mapWithConcurrency(marketTasks,publishConcurrency,async({eventId,market})=>{
    if(stopping)return {eventId,market,published:{skipped:true}};
    try{
      const published=await createInternalSportsbookMarket({
        actorType:"RISK_ENGINE",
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
  const databasePublishDurationMs=Date.now()-databasePublishStartedAt;

  let markets=0,selections=0;
  const publishedEvents=new Set();
  for(const outcome of outcomes){
    if(!outcome){skipped++;continue;}
    const {eventId,market}=outcome;
    if(outcome.error){
      const error=outcome.error;
      if(isExpectedPrematchTransition(error)){
        skipped++;eventStateChanged++;
        logger.info("Internal model market skipped: event left prematch state before publication",{
          eventId,marketCode:market.marketCode,
          periodCode:market.periodCode,lineValue:market.lineValue,code:error.code
        });
        continue;
      }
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
      const connectionTimeout=/timeout exceeded when trying to connect/i.test(String(error?.message||""));
      logger.warn("Internal model market publish rejected",{
        eventId,marketCode:market.marketCode,
        periodCode:market.periodCode,lineValue:market.lineValue,
        code:error?.code||"INTERNAL_MODEL_MARKET_PUBLISH_FAILED",
        errorName:String(error?.name||"Error").slice(0,80),
        errorMessage:sanitizeErrorMessage(error?.message),
        ...(connectionTimeout?{databasePool:{
          max:pool.options?.max??null,total:pool.totalCount,
          idle:pool.idleCount,waiting:pool.waitingCount
        }}:{})
      });
      continue;
    }
    if(outcome.published.skipped){skipped++;continue;}
    markets++;
    selections+=outcome.published.selections?.length||0;
    publishedEvents.add(eventId);
  }

  const marketCleanup=stopping
    ?{expectedMainMarkets:0,suspendedMarkets:0,suspendedSelections:0}
    :await suspendStaleModelMarkets(query,marketTasks,fixtureBatch.map(row=>row.provider_event_id));
  const {expectedMainMarkets,suspendedMarkets,suspendedSelections}=marketCleanup;
  const fixtureBatchTruncated=eligibleFixtureCount>fixtureBatch.length;
  return {
    fixtures:fixtureBatch.length,eligibleFixtures:eligibleFixtureCount,fixtureBatchTruncated,
    lookaheadHours,events:publishedEvents.size,markets,selections,skipped,
    unpriceable,failed,eventStateChanged,publishConcurrency,
    marketPreparationDurationMs,databasePublishDurationMs,
    durationMs:Date.now()-publishStartedAt,
    baselineApplied,baselineMissing,coldStartShadowFixtures,
    coldStartMarketsSkipped,uncalibratedHtMarketsSkipped,
    predictionSnapshotsInserted,predictionSnapshotsExisting,
    adaptiveBlendMarkets,adaptiveBlendBpsAverage:adaptiveBlendMarkets?Math.round(adaptiveBlendBpsTotal/adaptiveBlendMarkets):0,
    expectedMainMarkets,
    suspendedMarkets,suspendedSelections,
    baselineModelBlendBps,
    pricingSource:baselineApplied>0
      ?"gasterus-internal-model+regular-v1-fair-prior"
      :"gasterus-elo-poisson-internal",
    providerBaselineRequired:false,interrupted:stopping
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

function startLeaseRenewal(token){
  if(leaseTimer)clearInterval(leaseTimer);
  leaseTimer=setInterval(()=>{
    void redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token,String(LOCK_TTL_MS)]
    }).catch(error=>logger.warn("Internal model lease renewal failed",{code:error?.code||"INTERNAL_MODEL_LEASE_RENEWAL_FAILED"}));
  },60_000);
  leaseTimer.unref?.();
}

async function runCycle(){
  const cycleStartedAt=Date.now();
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
  startLeaseRenewal(token);
  try{
    const resultSync=await processVerifiedResults(safeInt("SPORTSBOOK_INTERNAL_MODEL_RESULTS_BATCH",200,1,1000));
    if(stopping)return {skipped:"shutdown",resultSync};
    const published=await publishMarkets({
      limit:safeInt("SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",100,1,100),
      marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
      expirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",900,30,900),
      lookaheadHours:safeInt("SPORTSBOOK_INTERNAL_MODEL_LOOKAHEAD_HOURS",12,1,72)
    });
    if(stopping)return {skipped:"shutdown",resultSync,published};
    const status={
      healthy:published.failed===0&&published.unpriceable===0,
      startedAt:new Date(cycleStartedAt).toISOString(),
      completedAt:new Date().toISOString(),
      durationMs:Date.now()-cycleStartedAt,
      resultSync,published
    };
    latestCycleStatus=status;
    await refreshHeartbeat();
    return status;
  }finally{
    if(leaseTimer){clearInterval(leaseTimer);leaseTimer=null;}
    cycleInProgress=false;
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
    await refreshHeartbeat().catch(error=>logger.warn("Internal model heartbeat refresh failed",{code:error?.code||"INTERNAL_MODEL_HEARTBEAT_FAILED"}));
  }
}

async function main(){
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
    providerBaselineRequired:false,
    marketPublicationPolicy:"REGULAR_V1_BASELINE_OR_BOTH_TEAMS_3_PLUS_MATCHES",
    htModelPolicy:"REGULAR_V1_BASELINE_ONLY_UNTIL_INDEPENDENT_CALIBRATION"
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
