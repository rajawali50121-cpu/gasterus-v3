import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { connectRedis, redis, closeRedis } from "./redis.js";
import { closeDatabase, query, tx } from "../db.js";
import { logger } from "../logger.js";
import { loadSoccerV4Config } from "./soccer-v4-config.js";
import { SoccerV4Client, getSoccerNextPageStart } from "./soccer-v4-client.js";
import { reserveSoccerV4Call, waitForSoccerV4RequestSlot, applySoccerV4RateLimitCooldown, getSoccerV4QuotaUsage } from "./soccer-v4-quota.js";
import { normalizeSportEventId } from "./results.js";
import { recordInternalBetstop } from "./internal-market-service.js";

const LOCK_KEY="sportsbook:soccer-v4:fixture-feed-lock:v1";
const STATUS_KEY="sportsbook:soccer-v4:fixture-status:v1";
const HEARTBEAT_KEY="sportsbook:soccer-v4:fixture-heartbeat:v1";
const LAST_DATE_PREFIX="sportsbook:soccer-v4:fixture-last-success:";
const LAST_TIMELINE_KEY="sportsbook:soccer-v4:timeline-last-success:v1";
const shutdown=new AbortController();
let stopping=false;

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
function eventParts(item){
  const event=item?.sport_event;
  const context=event?.sport_event_context||{};
  const status=item?.sport_event_status||{};
  const competitors=Array.isArray(event?.competitors)?event.competitors:[];
  const home=competitors.find(value=>String(value?.qualifier).toLowerCase()==="home");
  const away=competitors.find(value=>String(value?.qualifier).toLowerCase()==="away");
  const eventId=normalizeSportEventId(event?.id);
  const scheduledAt=event?.start_time;
  if(!eventId||!scheduledAt||!Number.isFinite(Date.parse(scheduledAt))||!home?.name||!away?.name)return null;
  const incoming=String(status.status||"not_started").toLowerCase();
  const eventStatus=incoming==="live"?"started":incoming==="ended"?"ended":incoming;
  return {
    eventId,scheduledAt:new Date(scheduledAt).toISOString(),
    sportId:context?.sport?.id||"sr:sport:1",
    competitionId:context?.competition?.id||null,
    competitionName:context?.competition?.name||context?.category?.name||"Kompetisi belum tersedia",
    eventStatus,homeName:String(home.name),awayName:String(away.name),
    startTimeConfirmed:event.start_time_confirmed===true,
    dateConfirmed:event.date_confirmed===true,
    replacedBy:normalizeSportEventId(event.replaced_by),
    payload:{
      ...item,startTimeConfirmed:event.start_time_confirmed===true,
      dateConfirmed:event.date_confirmed===true,
      replacedBy:normalizeSportEventId(event.replaced_by),
      fixtureSource:"sportradar-soccer-v4"
    }
  };
}
async function persistFixtures(items){
  const normalized=items.map(eventParts).filter(Boolean);
  return tx(async client=>{
    let inserted=0,updated=0;
    for(const event of normalized){
      const result=await client.query(`
        INSERT INTO sportsbook_v2_events(
          provider_event_id,sport_id,competition_id,competition_name,scheduled_at,
          event_status,home_name,away_name,snapshot_at,provider_payload
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9::jsonb)
        ON CONFLICT(provider_event_id) DO UPDATE SET
          sport_id=EXCLUDED.sport_id,
          competition_id=EXCLUDED.competition_id,
          competition_name=EXCLUDED.competition_name,
          scheduled_at=EXCLUDED.scheduled_at,
          event_status=CASE
            WHEN lower(sportsbook_v2_events.event_status) IN ('started','ended','closed','cancelled','abandoned','postponed')
              THEN sportsbook_v2_events.event_status
            ELSE EXCLUDED.event_status
          END,
          home_name=EXCLUDED.home_name,away_name=EXCLUDED.away_name,
          snapshot_at=now(),provider_payload=EXCLUDED.provider_payload
        RETURNING (xmax=0) AS inserted
      `,[event.eventId,event.sportId,event.competitionId,event.competitionName,
        event.scheduledAt,event.eventStatus,event.homeName,event.awayName,JSON.stringify(event.payload)]);
      if(result.rows[0]?.inserted)inserted++;else updated++;
    }
    return {received:items.length,normalized:normalized.length,inserted,updated};
  });
}

function normalizeTimelineItems(body){
  const rows=Array.isArray(body?.sport_events)?body.sport_events:[];
  return rows.map(item=>{
    const eventId=normalizeSportEventId(
      item?.sport_event_timeline_delta?.id||item?.sport_event?.id||
      item?.sport_event_timeline?.id||item?.id
    );
    const timeline=Array.isArray(item?.timeline)?item.timeline:
      Array.isArray(item?.sport_event_timeline?.timeline)?item.sport_event_timeline.timeline:[];
    return {eventId,item,timeline};
  }).filter(row=>row.eventId);
}
function incidentFor(event){
  const type=String(event?.type||"").toLowerCase();
  const description=String(event?.description||"").toLowerCase();
  const commentary=Array.isArray(event?.commentaries)
    ? event.commentaries.map(item=>String(item?.text||"")).join(" ").toLowerCase()
    : String(event?.commentary?.text||"").toLowerCase();
  if(["goal","own_goal","goal_scored"].includes(type))return {incidentType:"GOAL",reason:"Soccer v4 timeline: "+type};
  if(["penalty_awarded","penalty","penalty_kick"].includes(type)||
     String(event?.method||"").toLowerCase()==="penalty"||description==="penalty"||
     (type==="video_assistant_referee"&&commentary.includes("penalty")))
    return {incidentType:"PENALTY",reason:"Soccer v4 timeline: "+type+" "+description};
  if(["red_card","yellow_red_card","second_yellow"].includes(type)||
     description==="red_card"||
     (type==="video_assistant_referee"&&(description==="red_card"||commentary.includes("red card"))))
    return {incidentType:"RED_CARD",reason:"Soccer v4 timeline: "+type+" "+description};
  if(type==="video_assistant_referee"||description==="no_goal"||description==="no_penalty"||description==="no_red_card")
    return {incidentType:"VAR",reason:"Soccer v4 timeline: VAR "+(description||"review")};
  if(/danger|unknown_incident|other_dangerous/.test(type)||/dangerous incident|dangerous situation/.test(commentary))
    return {incidentType:"UNKNOWN_INCIDENT",reason:"Soccer v4 timeline: unclassified dangerous incident "+type};
  return null;
}
async function persistTimelines(rows){
  let saved=0,duplicates=0,incidents=0,betstops=0;
  for(const row of rows){
    const registered=await query("SELECT provider_event_id FROM sportsbook_v2_events WHERE provider_event_id=$1",[row.eventId]);
    if(!registered.rowCount)continue;
    const status=row.item?.sport_event_status||row.item?.sport_event_timeline_delta?.sport_event_status||{};
    const liveStatus=String(status.status||"").toLowerCase();
    await query(`
      UPDATE sportsbook_v2_events
      SET event_status=CASE WHEN $2 IN ('live','started') THEN 'started'
                            WHEN $2 IN ('ended','closed') THEN $2 ELSE event_status END,
          snapshot_at=now(),
          provider_payload=jsonb_set(
            COALESCE(provider_payload,'{}'::jsonb),
            '{liveStatus}',
            $3::jsonb,
            TRUE
          )
      WHERE provider_event_id=$1
    `,[row.eventId,liveStatus,JSON.stringify({
      status:liveStatus,matchStatus:status.match_status||null,
      homeScore:status.home_normaltime_score??status.home_score??null,
      awayScore:status.away_normaltime_score??status.away_score??null,
      generatedAt:row.item?.generated_at||null
    })]);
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
      if(!inserted.rowCount){duplicates++;continue;}
      saved++;
      const incident=incidentFor(event);
      if(incident){
        incidents++;
        await recordInternalBetstop({
          eventId:row.eventId,incidentType:incident.incidentType,reason:incident.reason,
          sourceEventKey:"sr-timeline:"+row.eventId+":"+timelineId
        });
        betstops++;
      }
    }
  }
  return {events:rows.length,timelineEvents:saved,duplicates,incidents,betstops};
}

async function runCycle(config,client,{now=Date.now()}={}){
  const token=randomUUID();
  const locked=await redis.set(LOCK_KEY,token,{NX:true,PX:15*60*1000});
  if(!locked)return {skipped:"fixture feed lock owned by another worker"};
  client.cycleCalls=0;
  try{
    const currentDate=utcDate(0,now);
    const futureDays=envInteger("SPORTRADAR_SOCCER_FIXTURE_DAYS_AHEAD",3,1,7);
    const candidates=Array.from({length:futureDays+1},(_,index)=>utcDate(index,now));
    const lastPolls={};
    for(const date of candidates)lastPolls[date]=Number(await redis.get(LAST_DATE_PREFIX+date)||0);
    const currentPollMs=envInteger("SPORTRADAR_SOCCER_FIXTURE_CURRENT_POLL_HOURS",6,1,24)*60*60*1000;
    const futurePollMs=24*60*60*1000;
    let fetched=0,received=0,inserted=0,updated=0,failedDates=[];
    for(let index=0;index<Math.min(2,config.maxCallsPerCycle);index++){
      const date=candidates.filter(value=>{
        const interval=value===currentDate?currentPollMs:futurePollMs;
        return !lastPolls[value]||now-lastPolls[value]>=interval;
      }).sort((a,b)=>(lastPolls[a]||0)-(lastPolls[b]||0)||a.localeCompare(b))[0];
      if(!date)break;
      let start=0,complete=false,dateReceived=0;
      for(let page=0;page<100;page++){
        const response=await client.getDailySchedules(date,{start,limit:200});
        const schedules=response.body.schedules;
        const persisted=await persistFixtures(schedules);
        received+=persisted.received;inserted+=persisted.inserted;updated+=persisted.updated;
        dateReceived+=schedules.length;
        const next=getSoccerNextPageStart({
          start,limit:200,returned:response.metadata.pageResultCount??schedules.length,
          maxResults:response.metadata.maxResults,resultCountHeader:response.metadata.resultCountHeader
        });
        if(next===0){complete=true;break;}
        start=next;
      }
      if(!complete){failedDates.push(date);continue;}
      fetched++;
      lastPolls[date]=now;
      await redis.set(LAST_DATE_PREFIX+date,String(now),{EX:45*24*60*60});
      await redis.set(HEARTBEAT_KEY,new Date(now).toISOString(),{EX:26*60*60});
    }

    const timelinePollMinutes=envInteger("SPORTRADAR_SOCCER_TIMELINE_POLL_MINUTES",120,15,1440);
    const previousTimeline=Number(await redis.get(LAST_TIMELINE_KEY)||0);
    let timeline=null;
    const hasLiveEvents=await query(`
      SELECT 1 FROM sportsbook_v2_events
      WHERE sport_id='sr:sport:1'
        AND lower(event_status) NOT IN ('ended','closed','cancelled','abandoned','postponed')
        AND scheduled_at BETWEEN now()-interval '4 hours' AND now()+interval '10 minutes'
      LIMIT 1
    `);
    const quota=await getSoccerV4QuotaUsage(redis,config,now);
    const keepForResults=Math.max(30,Math.floor(config.maxCallsPer30Days*0.25));
    if(hasLiveEvents.rowCount&&now-previousTimeline>=timelinePollMinutes*60_000&&
       quota.remaining>keepForResults&&client.cycleCalls<config.maxCallsPerCycle){
      const response=await client.getLiveTimelinesDelta();
      timeline=await persistTimelines(normalizeTimelineItems(response.body));
      await redis.set(LAST_TIMELINE_KEY,String(now),{EX:45*24*60*60});
    }
    const status={
      healthy:failedDates.length===0,
      complete:failedDates.length===0,
      completedAt:new Date(now).toISOString(),
      datesFetched:fetched,events:received,eventsInserted:inserted,eventsUpdated:updated,
      failedDates,timeline,liveTimelinePollMinutes:timelinePollMinutes,
      calls:client.cycleCalls,quotaRemaining:quota.remaining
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
  const client=new SoccerV4Client(config,{
    beforeRequest:async()=>{
      if(client.cycleCalls>=config.maxCallsPerCycle){
        const error=new Error("SOCCER_V4_CYCLE_BUDGET_EXHAUSTED");error.code=error.message;throw error;
      }
      await waitForSoccerV4RequestSlot(redis);
      await reserveSoccerV4Call(redis,config,Date.now(),{purpose:"feed"});
    },
    onRateLimit:({retryAfter})=>applySoccerV4RateLimitCooldown(redis,retryAfter),
    onResponse:metadata=>logger.info("Sportradar Soccer v4 fixture/timeline response",metadata)
  });
  const pollMs=envInteger("SPORTRADAR_SOCCER_FIXTURE_LOOP_MINUTES",60,5,360)*60_000;
  logger.info("Soccer v4 fixture/timeline worker started",{
    currentFixturesHours:envInteger("SPORTRADAR_SOCCER_FIXTURE_CURRENT_POLL_HOURS",6,1,24),
    timelineMinutes:envInteger("SPORTRADAR_SOCCER_TIMELINE_POLL_MINUTES",120,15,1440),
    callsPerCycle:config.maxCallsPerCycle
  });
  while(!stopping){
    try{const status=await runCycle(config,client);logger.info("Soccer v4 fixture/timeline cycle",status);}
    catch(error){logger.warn("Soccer v4 fixture/timeline cycle failed safely",{code:error?.code||"SOCCER_V4_FIXTURE_FEED_FAILED",retryAfter:error?.retryAfter||null});}
    await sleep(pollMs,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
}
process.once("SIGTERM",()=>{stopping=true;shutdown.abort();});
process.once("SIGINT",()=>{stopping=true;shutdown.abort();});
main().catch(error=>{
  logger.error("Soccer v4 fixture/timeline worker failed to start",{code:error?.code||"SOCCER_V4_FIXTURE_WORKER_START_FAILED"});
  process.exitCode=1;
}).finally(async()=>{await closeRedis().catch(()=>{});await closeDatabase().catch(()=>{});});
