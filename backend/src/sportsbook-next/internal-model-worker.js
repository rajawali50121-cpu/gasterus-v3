import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, query, tx } from "../db.js";
import { logger } from "../logger.js";
import { createInternalSportsbookMarket } from "./internal-market-service.js";
import { calculateSoccerFairMarkets, updateEloRatings } from "./internal-soccer-model.js";
import { loadOddsComparisonBaseline, blendBaselineProbabilities } from "./baseline-pricing.js";

const LOCK_KEY="sportsbook:internal-model:lock:v1";
const STATUS_KEY="sportsbook:internal-model:status:v1";
const HEARTBEAT_KEY="sportsbook:internal-model:heartbeat:v1";
const shutdown=new AbortController();
let stopping=false;

const clamp=(value,min,max)=>Math.min(max,Math.max(min,value));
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
async function processVerifiedResults(limit=200){
  const candidates=await query(`
    SELECT e.provider_event_id,e.provider_payload,e.scheduled_at,
           r.event_status,r.home_score,r.away_score
    FROM sportsbook_v2_events e
    JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
    LEFT JOIN sportsbook_internal_model_results processed
      ON processed.provider_event_id=e.provider_event_id
    WHERE processed.provider_event_id IS NULL
      AND r.result_source='sportradar-soccer-v4'
      AND r.verified=TRUE AND lower(r.event_status)='closed'
      AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
      AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
      AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
    ORDER BY e.scheduled_at ASC
    LIMIT $1
  `,[limit]);
  let processed=0,skipped=0;
  for(const row of candidates.rows){
    const pair=parseTeamPair(row);
    if(!pair){skipped++;continue;}
    const result=await tx(async client=>{
      const eventLock=await client.query(
        "SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1 FOR UPDATE",
        [row.provider_event_id]
      );
      if(!eventLock.rowCount)return false;
      const exists=await client.query(
        "SELECT 1 FROM sportsbook_internal_model_results WHERE provider_event_id=$1",
        [row.provider_event_id]
      );
      if(exists.rowCount)return false;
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
      if(!Number.isSafeInteger(homeScore)||!Number.isSafeInteger(awayScore)||homeScore<0||awayScore<0)return false;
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
    SELECT team_id,elo_rating::text,matches_played,goals_for,goals_against
    FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])
  `,[[home.id,away.id]]);
  const map=new Map(result.rows.map(row=>[row.team_id,row]));
  const h=map.get(home.id),a=map.get(away.id);
  return {
    homeRating:Number(h.elo_rating),awayRating:Number(a.elo_rating),
    homeMatches:Number(h.matches_played),awayMatches:Number(a.matches_played),
    homeGoalsFor:Number(h.goals_for),homeGoalsAgainst:Number(h.goals_against),
    awayGoalsFor:Number(a.goals_for),awayGoalsAgainst:Number(a.goals_against)
  };
}
function marketIdentityKey(market) {
  const line = market.lineValue == null ? "NULL" : Number(market.lineValue).toFixed(4);
  return [market.marketCode, market.periodCode, line].join("|");
}

async function publishMarkets({
  limit=40,
  marginBps=500,
  expirySeconds=600,
  modelBlendBps=0,
  prematchBaselineMaxAgeMs=6*60*60*1000,
  regularBaselineMaxAgeMs=78*60*60*1000
}={}) {
  const fixtures=await query(
    "SELECT e.provider_event_id,e.home_name,e.away_name,e.scheduled_at,e.provider_payload, " +
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b " +
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active, " +
    "COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE) AS start_time_confirmed " +
    "FROM sportsbook_v2_events e WHERE e.sport_id='sr:sport:1' " +
    "AND e.scheduled_at > now()+interval '5 minutes' " +
    "AND e.scheduled_at < now()+interval '72 hours' " +
    "AND lower(e.event_status) IN ('not_started','scheduled') " +
    "AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE " +
    "AND NOT EXISTS(SELECT 1 FROM sportsbook_internal_betstops b " +
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) " +
    "ORDER BY e.scheduled_at ASC LIMIT $1",
    [limit]
  );
  const baselineByEvent=await loadOddsComparisonBaseline(
    fixtures.rows.map(event=>event.provider_event_id),
    {prematchMaxAgeMs:prematchBaselineMaxAgeMs,regularMaxAgeMs:regularBaselineMaxAgeMs}
  );
  let events=0,markets=0,selections=0,skipped=0,unpriceable=0,failed=0;
  let baselineMarkets=0,baselineMissing=0,modelBlendedMarkets=0;
  for(const event of fixtures.rows){
    const pair=parseTeamPair(event);
    if(!pair){skipped++;continue;}
    const baselines=baselineByEvent.get(event.provider_event_id)||[];
    if(!baselines.length){baselineMissing++;skipped++;continue;}
    const ratings=await loadRatings(pair.home,pair.away);
    const model=calculateSoccerFairMarkets(ratings);
    const modelByIdentity=new Map(model.markets.map(market=>[marketIdentityKey(market),market]));
    let eventMarkets=0;
    for(const baseline of baselines){
      baselineMarkets++;
      if(!Number.isFinite(Date.parse(baseline.validUntil)) ||
         Date.parse(baseline.validUntil) <= Date.now()+30_000){
        skipped++;
        continue;
      }
      try{
        const modelMarket=modelByIdentity.get(marketIdentityKey(baseline));
        if(modelBlendBps>0&&!modelMarket){skipped++;continue;}
        const fairSelections=blendBaselineProbabilities({
          baselineSelections:baseline.selections,
          modelSelections:modelMarket?.selections||[],
          modelBlendBps
        });
        const published=await createInternalSportsbookMarket({
          actorType:"RISK_ENGINE",
          input:{
            providerEventId:event.provider_event_id,
            marketCode:baseline.marketCode,
            periodCode:baseline.periodCode,
            lineValue:baseline.lineValue,
            marginBps,
            expirySeconds,
            oddsOrigin:"MODEL",
            pricingEvidence:{
              source:baseline.source,
              sourceUpdatedAt:baseline.sourceUpdatedAt,
              validUntil:baseline.validUntil,
              providerMarketKeys:baseline.providerMarketKeys,
              bookCount:baseline.bookCount,
              modelBlendBps
            },
            selections:fairSelections.map(item=>({
              selectionCode:item.selectionCode,
              fairProbability:item.fairProbability
            }))
          }
        });
        if(published.skipped){skipped++;continue;}
        markets++;selections+=published.selections?.length||0;eventMarkets++;
        if(modelBlendBps>0)modelBlendedMarkets++;
      }catch(error){
        if(error?.code==="INTERNAL_ODDS_OUT_OF_RANGE"&&
           ["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"].includes(baseline.marketCode)&&
           Number.isFinite(baseline.lineValue)){
          skipped++;
          unpriceable++;
          logger.info("Internal baseline market skipped: outside supported odds range",{
            eventId:event.provider_event_id,marketCode:baseline.marketCode,
            periodCode:baseline.periodCode,lineValue:baseline.lineValue,
            code:error.code,maxDecimalOdds:1000
          });
          continue;
        }
        failed++;
        logger.warn("Internal baseline market publish rejected",{
          eventId:event.provider_event_id,marketCode:baseline.marketCode,
          periodCode:baseline.periodCode,lineValue:baseline.lineValue,
          code:error?.code||"INTERNAL_BASELINE_MARKET_PUBLISH_FAILED"
        });
      }
    }
    if(eventMarkets)events++;
  }
  return {
    fixtures:Number(fixtures.rowCount||0),events,markets,selections,skipped,
    unpriceable,failed,baselineEvents:baselineByEvent.size,baselineMarkets,
    baselineMissing,modelBlendBps,modelBlendedMarkets
  };
}
function candidatesCount(value){return Number(value||0);}

async function runCycle(){
  const token=randomUUID();
  const locked=await redis.set(LOCK_KEY,token,{NX:true,PX:4*60*1000});
  if(!locked)return {skipped:"another internal model worker owns the lease"};
  try{
    const resultSync=await processVerifiedResults(safeInt("SPORTSBOOK_INTERNAL_MODEL_RESULTS_BATCH",200,1,1000));
    const published=await publishMarkets({
      limit:safeInt("SPORTSBOOK_INTERNAL_MODEL_FIXTURE_BATCH",40,1,200),
      marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
      expirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",600,30,900),
      modelBlendBps:safeInt("SPORTSBOOK_MODEL_BLEND_BPS",0,0,5000),
      prematchBaselineMaxAgeMs:safeInt("SPORTSBOOK_ODDS_BASELINE_MAX_AGE_SECONDS",21600,60,86400)*1000,
      regularBaselineMaxAgeMs:safeInt("SPORTSBOOK_REGULAR_BASELINE_MAX_AGE_SECONDS",280800,3600,604800)*1000
    });
    const status={
      healthy:published.failed===0,
      completedAt:new Date().toISOString(),
      resultSync,published
    };
    await redis.set(STATUS_KEY,JSON.stringify(status),{EX:15*60});
    await redis.set(HEARTBEAT_KEY,status.completedAt,{EX:15*60});
    return status;
  }finally{
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
  }
}

async function main(){
  await connectRedis();
  const intervalMs=safeInt("SPORTSBOOK_INTERNAL_MODEL_POLL_SECONDS",300,60,900)*1000;
  logger.info("GASTERUS internal Soccer Elo/Poisson model worker started",{
    intervalSeconds:intervalMs/1000,
    marginBps:safeInt("SPORTSBOOK_INTERNAL_MARGIN_BPS",500,1,2500),
    oddsExpirySeconds:safeInt("SPORTSBOOK_INTERNAL_ODDS_EXPIRY_SECONDS",600,30,900),
    modelBlendBps:safeInt("SPORTSBOOK_MODEL_BLEND_BPS",0,0,5000),
    prematchBaselineMaxAgeSeconds:safeInt("SPORTSBOOK_ODDS_BASELINE_MAX_AGE_SECONDS",21600,60,86400),
    regularBaselineMaxAgeSeconds:safeInt("SPORTSBOOK_REGULAR_BASELINE_MAX_AGE_SECONDS",280800,3600,604800)
  });
  while(!stopping){
    try{logger.info("GASTERUS internal model cycle",await runCycle());}
    catch(error){
      logger.error("GASTERUS internal model cycle failed",{
        code:error?.code||error?.message||"INTERNAL_MODEL_CYCLE_FAILED"
      });
      await redis.set(STATUS_KEY,JSON.stringify({
        healthy:false,completedAt:new Date().toISOString(),
        errorCode:error?.code||"INTERNAL_MODEL_CYCLE_FAILED"
      }),{EX:15*60}).catch(()=>{});
    }
    await sleep(intervalMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}
process.once("SIGTERM",()=>{stopping=true;shutdown.abort();});
process.once("SIGINT",()=>{stopping=true;shutdown.abort();});
main().catch(error=>{
  logger.error("GASTERUS internal model worker failed to start",{code:error?.code||"INTERNAL_MODEL_WORKER_START_FAILED"});
  process.exitCode=1;
}).finally(async()=>{await closeRedis().catch(()=>{});await closeDatabase().catch(()=>{});});
