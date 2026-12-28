import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, query, tx } from "../db.js";
import { quotaLedgerPool, closeDatabase as closeSportsbookDatabase } from "./db.js";
import { logger } from "../logger.js";
import { loadSoccerV4Config } from "./soccer-v4-config.js";
import { SoccerV4Client, getSoccerNextPageStart, parseSoccerGeneratedAt } from "./soccer-v4-client.js";
import { selectDueSoccerFixtureDate, listPartialSoccerFixtureDates } from "./soccer-v4-fixture-scheduler.js";
import { waitForSoccerV4RequestSlot, applySoccerV4RateLimitCooldown, canRunRoutineSoccerSync } from "./soccer-v4-quota.js";
import { createAuthoritativeQuotaLedger } from "./authoritative-quota-ledger.js";
import { createQuotaLedgerHooks, SPORTRADAR_QUOTA_ACCOUNT_KEYS } from "./quota-ledger-client.js";
import { normalizeSoccerV4FixtureItem, normalizeSoccerV4EventStatus } from "./soccer-v4-fixture-normalize.js";
import { normalizeSoccerV4TimelineItems, normalizeSoccerV4TimelineEventMetadata, normalizeSoccerV4LiveStatus, classifySoccerV4TimelineIncident, classifySoccerV4MatchSituation } from "./soccer-v4-timeline.js";
import { recordInternalBetstop } from "./internal-market-service.js";
import { createRedisLease } from "./worker-lease.js";

const LOCK_KEY="sportsbook:soccer-v4:fixture-feed-lock:v2";
const STATUS_KEY="sportsbook:soccer-v4:fixture-status:v1";
const HEARTBEAT_KEY="sportsbook:soccer-v4:fixture-heartbeat:v1";
const LAST_DATE_PREFIX="sportsbook:soccer-v4:fixture-last-success:";
const FORCE_DATE_PREFIX="sportsbook:soccer-v4:fixture-force-once:";
const PAGE_CURSOR_PREFIX="sportsbook:soccer-v4:fixture-page-cursor:";
const LAST_TIMELINE_KEY="sportsbook:soccer-v4:timeline-last-success:v1";
const LOCK_TTL_MS=15*60*1000;
const LOCK_RENEW_INTERVAL_MS=60*1000;
const shutdown=new AbortController();
let stopping=false;
let activeFixtureLease=null;
function assertFixtureLease(){activeFixtureLease?.assertOwned();}

function envInteger(name,fallback,min,max){
  const value=Number(process.env[name]??fallback);
  if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error(name+" is outside its allowed range");
  return value;
}
function utcDate(offset,now=Date.now()){
  const date=new Date(now+offset*86_400_000);
  return date.toISOString().slice(0,10);
}
function parseJson(value){try{return value?JSON.parse(value):null;}catch{return null;}}
async function persistFixtures(items,providerGeneratedAt){
  assertFixtureLease();
  const normalized=items.map(normalizeSoccerV4FixtureItem).filter(Boolean);
  return tx(async client=>{
    let inserted=0,updated=0;
    for(const event of normalized){
      assertFixtureLease();
      const result=await client.query(`
        INSERT INTO sportsbook_v2_events(
          provider_event_id,sport_id,competition_id,competition_name,scheduled_at,
          event_status,home_name,away_name,snapshot_at,provider_generated_at,provider_payload
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9::timestamptz,$10::jsonb)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          sport_id=EXCLUDED.sport_id,
          competition_id=EXCLUDED.competition_id,
          competition_name=EXCLUDED.competition_name,
          scheduled_at=EXCLUDED.scheduled_at,
          event_status=CASE
            WHEN lower(sportsbook_v2_events.event_status) IN ('closed','cancelled','abandoned','postponed')
              THEN sportsbook_v2_events.event_status
            WHEN EXCLUDED.event_status='unknown'
              THEN sportsbook_v2_events.event_status
            WHEN lower(sportsbook_v2_events.event_status) IN ('started','suspended','interrupted','ended')
              AND EXCLUDED.event_status IN ('not_started','delayed')
              THEN sportsbook_v2_events.event_status
            WHEN lower(sportsbook_v2_events.event_status)='ended'
              AND EXCLUDED.event_status IN ('started','suspended','interrupted')
              THEN sportsbook_v2_events.event_status
            ELSE EXCLUDED.event_status
          END,
          home_name=EXCLUDED.home_name,away_name=EXCLUDED.away_name,
          snapshot_at=now(),provider_generated_at=EXCLUDED.provider_generated_at,
          provider_payload=COALESCE(sportsbook_v2_events.provider_payload,'{}'::jsonb)
            || (EXCLUDED.provider_payload - 'isInPlay')
            || jsonb_build_object('isInPlay',CASE
              WHEN lower(sportsbook_v2_events.event_status) IN ('ended','closed','cancelled','abandoned','postponed') THEN FALSE
              WHEN lower(EXCLUDED.event_status) IN ('ended','closed','cancelled','abandoned','postponed') THEN FALSE
              WHEN lower(sportsbook_v2_events.event_status) IN ('started','suspended','interrupted') THEN TRUE
              WHEN lower(EXCLUDED.event_status) IN ('started','suspended','interrupted') THEN TRUE
              ELSE FALSE END)
        RETURNING (xmax=0) AS inserted
      `,[event.eventId,event.sportId,event.competitionId,event.competitionName,
        event.scheduledAt,event.eventStatus,event.homeName,event.awayName,
        providerGeneratedAt,JSON.stringify(event.payload)]);
      if(result.rows[0]?.inserted)inserted++;else updated++;
    }
    return {received:items.length,normalized:normalized.length,inserted,updated};
  });
}

async function persistTimelines(rows){
  let saved=0,duplicates=0,incidents=0,betstops=0;
  for(const row of rows){
    assertFixtureLease();
    const registered=await query("SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1",[row.eventId]);
    if(!registered.rowCount)continue;
    const status=row.status||row.item?.sport_event_status||{};
    const providerStatus=String(status.status||"").trim().toLowerCase();
    const eventStatus=normalizeSoccerV4EventStatus(providerStatus);
    const eventMetadata=normalizeSoccerV4TimelineEventMetadata(row.item);
    const liveStatus=normalizeSoccerV4LiveStatus(status,row.item?.generated_at);
    const liveStatusJson=liveStatus?JSON.stringify(liveStatus):null;
    const dangerousSituation=classifySoccerV4MatchSituation(status);
    if(dangerousSituation){
      const updatedAt=String(status?.match_situation?.updated_at||"dangerous");
      await recordInternalBetstop({
        eventId:row.eventId,incidentType:dangerousSituation.incidentType,
        reason:dangerousSituation.reason,
        sourceEventKey:"sr-situation:"+row.eventId+":"+updatedAt,
        redisClient:redis
      });
      betstops++;
    }
    await query(`
      UPDATE sportsbook_v2_events
      SET event_status=CASE
            WHEN $2::text IS NULL THEN event_status
            WHEN lower(event_status) IN ('closed','cancelled','abandoned','postponed') THEN event_status
            WHEN lower(event_status) IN ('started','suspended','interrupted','ended')
              AND $2 IN ('not_started','delayed') THEN event_status
            WHEN lower(event_status)='ended'
              AND $2 IN ('started','suspended','interrupted') THEN event_status
            ELSE $2
          END,
          snapshot_at=now(),
          provider_payload=(CASE
            WHEN $3::jsonb IS NULL THEN COALESCE(provider_payload,'{}'::jsonb)
            WHEN NULLIF(provider_payload #>> '{liveStatus,generatedAt}','') IS NOT NULL
              AND (NULLIF($3::jsonb->>'generatedAt','') IS NULL
                OR (provider_payload #>> '{liveStatus,generatedAt}')::timestamptz >
                   ($3::jsonb->>'generatedAt')::timestamptz)
              THEN COALESCE(provider_payload,'{}'::jsonb)
            ELSE jsonb_set(COALESCE(provider_payload,'{}'::jsonb),'{liveStatus}',$3::jsonb,TRUE)
          END)
          || jsonb_build_object('isInPlay',CASE
            WHEN lower(event_status) IN ('ended','closed','cancelled','abandoned','postponed') THEN FALSE
            WHEN $2 IN ('ended','closed','cancelled','abandoned','postponed') THEN FALSE
            WHEN lower(event_status) IN ('started','suspended','interrupted') THEN TRUE
            WHEN $2 IN ('started','suspended','interrupted') THEN TRUE
            ELSE FALSE END)
          || CASE WHEN $4::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('replacedBy',$4::text) END
          || CASE WHEN $5::boolean IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('startTimeConfirmed',$5::boolean) END
          || CASE WHEN $6::boolean IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('dateConfirmed',$6::boolean) END
      WHERE provider_event_id=$1
    `,[row.eventId,eventStatus,liveStatusJson,eventMetadata.replacedBy,eventMetadata.startTimeConfirmed,eventMetadata.dateConfirmed]);
    for(const event of row.timeline){
      const timelineId=String(event?.id??"");
      const type=String(event?.type||"unknown").slice(0,100);
      if(!timelineId)continue;
      const inserted=await query(`
        INSERT INTO sportsbook_soccer_v4_timeline_events(
          provider_event_id,timeline_event_id,event_type,occurred_at,description,payload
        ) VALUES($1,$2,$3,$4,$5,$6::jsonb)
        ON CONFLICT(provider_event_id,timeline_event_id) DO NOTHING
        RETURNING timeline_event_id
      `,[row.eventId,timelineId,type,
        event?.time&&Number.isFinite(Date.parse(event.time))?event.time:null,
        String(event?.description||"").slice(0,500),JSON.stringify(event)]);
      if(!inserted.rowCount)duplicates++;
      else saved++;
      // Betstop is idempotently retried even when a timeline row was committed
      // before a prior worker crash interrupted the separate betstop transaction.
      const incident=classifySoccerV4TimelineIncident(event);
      if(incident){
        incidents++;
        await recordInternalBetstop({
          eventId:row.eventId,incidentType:incident.incidentType,reason:incident.reason,
          sourceEventKey:"sr-timeline:"+row.eventId+":"+timelineId,
          redisClient:redis
        });
        betstops++;
      }
    }
  }
  return {events:rows.length,timelineEvents:saved,duplicates,incidents,betstops};
}

async function runCycle(config,client,ledger,{now=Date.now(),scheduleOnly=false}={}){
  const token=randomUUID();
  const locked=await redis.set(LOCK_KEY,token,{NX:true,PX:LOCK_TTL_MS});
  if(!locked)return {skipped:"fixture feed lock owned by another worker"};
  const lease=await createRedisLease({redis,key:LOCK_KEY,token,ttlMs:LOCK_TTL_MS,renewIntervalMs:LOCK_RENEW_INTERVAL_MS,onLost:()=>{stopping=true;shutdown.abort();}});
  activeFixtureLease=lease;
  client.cycleCalls=0;
  client.cycleId=new Date(now).toISOString();
  try{
    lease.assertOwned();
    const currentDate=utcDate(0,now);
    const futureDays=envInteger("SPORTRADAR_SOCCER_FIXTURE_DAYS_AHEAD",3,1,7);
    const requestedForceDate=String(process.env.SPORTRADAR_SOCCER_FIXTURE_FORCE_DATE||"").trim();
    const forceRunId=String(process.env.SPORTRADAR_SOCCER_FIXTURE_FORCE_RUN_ID||"").trim();
    const normalCandidates=Array.from({length:futureDays+1},(_,index)=>utcDate(index,now));
    const candidates=scheduleOnly&&requestedForceDate?[requestedForceDate]:normalCandidates;
    if(requestedForceDate&&(!/^\d{4}-\d{2}-\d{2}$/.test(requestedForceDate)||!normalCandidates.includes(requestedForceDate))){
      throw new Error("SOCCER_V4_FIXTURE_FORCE_DATE_INVALID");
    }
    if(scheduleOnly&&(!/^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/.test(forceRunId))){
      throw new Error("SOCCER_V4_FIXTURE_FORCE_RUN_ID_INVALID");
    }
    let forceDateClaimed=false;
    const lastPolls={};
    for(const date of candidates)lastPolls[date]=Number(await redis.get(LAST_DATE_PREFIX+date)||0);
    const currentPollMs=envInteger("SPORTRADAR_SOCCER_FIXTURE_CURRENT_POLL_HOURS",6,1,24)*60*60*1000;
    const futurePollMs=24*60*60*1000;
    let fetched=0,received=0,inserted=0,updated=0,quotaBlocked=false;
    // Results alone may consume the protected reserve. Fixture and timeline
    // calls are routine and must stop above that floor.
    const timelinePollMinutes=envInteger("SPORTRADAR_SOCCER_TIMELINE_POLL_MINUTES",120,15,1440);
    let timeline=null;
    if(!scheduleOnly){
      const previousTimeline=Number(await redis.get(LAST_TIMELINE_KEY)||0);
      const hasLiveEvents=await query(`
        SELECT 1 FROM sportsbook_v2_events
        WHERE sport_id='sr:sport:1'
          AND lower(event_status) NOT IN ('ended','closed','cancelled','abandoned','postponed')
          AND scheduled_at BETWEEN now()-interval '4 hours' AND now()+interval '10 minutes'
        LIMIT 1
      `);
      const quotaBeforeSchedule=await ledger.getUsage({accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider});
      const timelineDue=Boolean(hasLiveEvents.rowCount)&&now-previousTimeline>=timelinePollMinutes*60_000;
      if(timelineDue&&!canRunRoutineSoccerSync(quotaBeforeSchedule))quotaBlocked=true;
      if(timelineDue&&canRunRoutineSoccerSync(quotaBeforeSchedule)&&client.cycleCalls<config.maxCallsPerCycle){
        lease.assertOwned();
        const response=await client.getLiveTimelines();
        lease.assertOwned();
        timeline=await persistTimelines(normalizeSoccerV4TimelineItems(response.body));
        await redis.set(LAST_TIMELINE_KEY,String(now),{EX:45*24*60*60});
      }
    }
    for(let index=0;index<Math.min(2,config.maxCallsPerCycle);index++){
      if(client.cycleCalls>=config.maxCallsPerCycle)break;
      const cursors={};
      for(const value of candidates)cursors[value]=Number(await redis.get(PAGE_CURSOR_PREFIX+value)||0);
      const hasPartialCursor=candidates.some(value=>cursors[value]>0);
      const quotaBeforeSelection=await ledger.getUsage({accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider});
      if(!canRunRoutineSoccerSync(quotaBeforeSelection)){
        quotaBlocked=true;
        break;
      }
      if(requestedForceDate&&!forceDateClaimed&&(!hasPartialCursor||Boolean(forceRunId))){
        const forceMarkerKey=forceRunId
          ? FORCE_DATE_PREFIX+requestedForceDate+":"+forceRunId
          : FORCE_DATE_PREFIX+requestedForceDate;
        const claim=await redis.set(
          forceMarkerKey,client.cycleId,{NX:true,EX:45*24*60*60}
        );
        forceDateClaimed=Boolean(claim);
        if(forceDateClaimed)logger.info("One-time Soccer v4 schedule date claimed",{date:requestedForceDate});
        else logger.info("One-time Soccer v4 schedule date already consumed",{date:requestedForceDate});
      }
      const date=selectDueSoccerFixtureDate({
        candidates,lastPolls,cursors,currentDate,now,currentPollMs,futurePollMs,
        forceDate:forceDateClaimed?requestedForceDate:null
      });
      if(!date)break;
      if(forceDateClaimed&&date===requestedForceDate)forceDateClaimed=false;
      const quotaBeforeFixture=await ledger.getUsage({accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider});
      if(!canRunRoutineSoccerSync(quotaBeforeFixture)){
        quotaBlocked=true;
        break;
      }
      const start=cursors[date]||0;
      lease.assertOwned();
      const response=await client.getDailySchedules(date,{start,limit:200});
      lease.assertOwned();
      const schedules=response.body.schedules;
      const providerGeneratedAt=parseSoccerGeneratedAt(response.body.generated_at);
      lease.assertOwned();
      const persisted=await persistFixtures(schedules,providerGeneratedAt);
      received+=persisted.received;inserted+=persisted.inserted;updated+=persisted.updated;
      const nextStart=getSoccerNextPageStart({
        start,limit:200,returned:response.metadata.pageResultCount??schedules.length,
        maxResults:response.metadata.maxResults,resultCountHeader:response.metadata.resultCountHeader
      });
      if(nextStart===0){
        fetched++;
        lastPolls[date]=now;
        await redis.del(PAGE_CURSOR_PREFIX+date);
        await redis.set(LAST_DATE_PREFIX+date,String(now),{EX:45*24*60*60});
        if(requestedForceDate&&date===requestedForceDate)break;
      }else{
        await redis.set(PAGE_CURSOR_PREFIX+date,String(nextStart),{EX:45*24*60*60});
      }
      await redis.set(HEARTBEAT_KEY,new Date(now).toISOString(),{EX:26*60*60});
    }

    lease.assertOwned();
    const finalCursors={};
    for(const date of candidates)finalCursors[date]=Number(await redis.get(PAGE_CURSOR_PREFIX+date)||0);
    const partialDates=listPartialSoccerFixtureDates(candidates,finalCursors);
    const quota=await ledger.getUsage({accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider});
    const status={
      healthy:!quotaBlocked,
      complete:partialDates.length===0&&!quotaBlocked,
      paginationComplete:partialDates.length===0,
      quotaBlocked,
      partialDates,
      completedAt:new Date(now).toISOString(),
      forcedDate:scheduleOnly?requestedForceDate:null,
      forceRunId:scheduleOnly?forceRunId:null,
      datesFetched:fetched,events:received,eventsInserted:inserted,eventsUpdated:updated,
      timeline,liveTimelinePollMinutes:timelinePollMinutes,
      calls:client.cycleCalls,quotaRemaining:quota.bootstrapped?quota.remaining:null,
      quotaRoutineRemaining:quota.bootstrapped?quota.routineRemaining:null
    };
    await redis.set(STATUS_KEY,JSON.stringify(status),{EX:48*60*60});
    await redis.set(HEARTBEAT_KEY,status.completedAt,{EX:26*60*60});
    return status;
  }catch(error){
    await redis.set(STATUS_KEY,JSON.stringify({
      healthy:false,complete:false,attemptedAt:new Date().toISOString(),
      code:error?.code||"SOCCER_V4_FIXTURE_FEED_FAILED",
      httpStatus:Number.isFinite(error?.httpStatus)?error.httpStatus:null
    }),{EX:6*60*60}).catch(()=>{});
    throw error;
  }finally{
    await lease.stop();
    if(activeFixtureLease===lease)activeFixtureLease=null;
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",{
      keys:[LOCK_KEY],arguments:[token]
    });
  }
}

async function main(){
  const config=loadSoccerV4Config();
  if(!config.enabled){
    logger.info("Soccer v4 fixture/timeline worker disabled; no provider requests sent");
    return;
  }
  await connectRedis();
  const ledger=createAuthoritativeQuotaLedger({pool:quotaLedgerPool,cache:redis});
  await ledger.ensureAccount({
    accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider,
    providerProduct:"SOCCER_V4",budgetScope:"PROVIDER",
    quotaLimit:config.maxCallsPer30Days,safetyFloor:config.resultsReserveCallsPer30Days
  });
  const quotaHooks=createQuotaLedgerHooks({
    ledger,
    budgets:[{accountKey:SPORTRADAR_QUOTA_ACCOUNT_KEYS.soccerV4Provider}],
    purposeDefault:"routine",
    waitForSlot:signal=>waitForSoccerV4RequestSlot(redis,{signal})
  });
  const client=new SoccerV4Client(config,{
    signal:shutdown.signal,
    requireQuota:true,
    beforeRequest:async (signal,request={})=>{
      signal?.throwIfAborted();
      assertFixtureLease();
      if(client.cycleCalls>=config.maxCallsPerCycle){
        const error=new Error("SOCCER_V4_CYCLE_BUDGET_EXHAUSTED");error.code=error.message;throw error;
      }
      return quotaHooks.beforeRequest(signal,request);
    },
    onOutcome:quotaHooks.onOutcome,
    onRateLimit:({retryAfter})=>applySoccerV4RateLimitCooldown(redis,retryAfter),
    onResponse:metadata=>logger.info("Sportradar Soccer v4 fixture/timeline response",metadata)
  });
  const pollMs=envInteger("SPORTRADAR_SOCCER_FIXTURE_LOOP_MINUTES",60,5,360)*60_000;
  logger.info("Soccer v4 fixture/timeline worker started",{
    currentFixturesHours:envInteger("SPORTRADAR_SOCCER_FIXTURE_CURRENT_POLL_HOURS",6,1,24),
    timelineMinutes:envInteger("SPORTRADAR_SOCCER_TIMELINE_POLL_MINUTES",120,15,1440),
    callsPerCycle:config.maxCallsPerCycle
  });
  if(process.argv.includes("--one-shot")){
    const date=String(process.env.SPORTRADAR_SOCCER_FIXTURE_FORCE_DATE||"").trim();
    const runId=String(process.env.SPORTRADAR_SOCCER_FIXTURE_FORCE_RUN_ID||"").trim();
    const marker=FORCE_DATE_PREFIX+date+":"+runId;
    const previous=parseJson(await redis.get(STATUS_KEY));
    if(await redis.get(marker)){
      if(previous?.complete===true&&previous?.datesFetched===1&&previous?.forcedDate===date&&previous?.forceRunId===runId&&Number(previous?.calls)<=2){
        logger.info("Soccer v4 one-shot schedule refresh already completed",{date,runId,calls:previous.calls});
        return;
      }
      logger.error("Soccer v4 one-shot run ID was already consumed without a complete schedule refresh",{date,runId});
      process.exitCode=2;
      return;
    }
    const status=await runCycle(config,client,ledger,{scheduleOnly:true});
    logger.info("Soccer v4 one-shot Daily Schedules refresh completed",status);
    if(status.datesFetched!==1||status.complete!==true||status.calls>2){
      logger.error("Soccer v4 one-shot Daily Schedules refresh did not complete within its two-call budget",{date,runId,calls:status.calls,datesFetched:status.datesFetched,complete:status.complete});
      process.exitCode=2;
    }
    return;
  }
  while(!stopping){
    let nextPollMs=pollMs;
    try{
      const status=await runCycle(config,client,ledger);
      logger.info("Soccer v4 fixture/timeline cycle",status);
      if(status?.skipped)nextPollMs=30_000;
      else if(status?.complete===false)nextPollMs=60_000;
    }catch(error){
      logger.warn("Soccer v4 fixture/timeline cycle failed safely",{code:error?.code||"SOCCER_V4_FIXTURE_FEED_FAILED",retryAfter:error?.retryAfter||null});
    }
    await sleep(nextPollMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}
process.once("SIGTERM",()=>{stopping=true;shutdown.abort();});
process.once("SIGINT",()=>{stopping=true;shutdown.abort();});
main().catch(error=>{
  logger.error("Soccer v4 fixture/timeline worker failed to start",{code:error?.code||"SOCCER_V4_FIXTURE_WORKER_START_FAILED"});
  process.exitCode=1;
}).finally(async()=>{await closeRedis().catch(()=>{});await closeDatabase().catch(()=>{});await closeSportsbookDatabase().catch(()=>{});});
