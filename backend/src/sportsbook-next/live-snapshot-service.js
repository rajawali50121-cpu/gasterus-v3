import { query } from "../db.js";

export function mapInternalLiveSnapshotRow(row,now=Date.now()) {
  const sourceTimestamp=Date.parse(String(row.source_updated_at||""));
  const sourceUpdatedAt=Number.isFinite(sourceTimestamp)?new Date(sourceTimestamp).toISOString():null;
  const sourceAgeSeconds=Number.isFinite(sourceTimestamp)
    ?Math.max(0,Math.floor((now-sourceTimestamp)/1000)):null;
  const homeScore=row.home_score==null||row.home_score===""?NaN:Number(row.home_score);
  const awayScore=row.away_score==null||row.away_score===""?NaN:Number(row.away_score);
  return {
    id:row.id,competition:row.competition,home:row.home,away:row.away,
    scheduled:row.scheduled,status:String(row.status||"started").toLowerCase(),
    matchStatus:row.match_status||null,
    isInPlay:row.is_in_play===true,
    liveScore:Number.isFinite(homeScore)&&Number.isFinite(awayScore)
      ?{home:homeScore,away:awayScore}:null,
    periodScores:Array.isArray(row.period_scores)?row.period_scores:[],
    clock:row.clock||null,
    clockData:row.clock_data&&typeof row.clock_data==="object"?row.clock_data:null,
    matchSituation:row.match_situation||null,
    sourceUpdatedAt,sourceAgeSeconds,
    stale:sourceAgeSeconds===null||sourceAgeSeconds>10_800,
    betstopActive:row.betstop_active===true,
    timeline:Array.isArray(row.timeline)?row.timeline:[]
  };
}

export async function readInternalSportsbookLiveSnapshot({ now = Date.now() } = {}) {
  const { rows } = await query(
    "SELECT e.provider_event_id AS id,e.competition_name AS competition,"+
    "e.home_name AS home,e.away_name AS away,e.scheduled_at AS scheduled,"+
    "e.event_status AS status,e.provider_payload->'liveStatus'->>'matchStatus' AS match_status,"+
    "e.provider_payload->'liveStatus'->>'homeScore' AS home_score,"+
    "e.provider_payload->'liveStatus'->>'awayScore' AS away_score,"+
    "e.provider_payload->'liveStatus'->>'clock' AS clock,"+
    "e.provider_payload->'liveStatus'->'clock' AS clock_data,"+
    "e.provider_payload->'liveStatus'->'periodScores' AS period_scores,"+
    "e.provider_payload->'liveStatus'->'matchSituation' AS match_situation,"+
    "COALESCE((e.provider_payload->>'isInPlay')::boolean,"+
    "(e.provider_payload->'liveStatus'->>'isInPlay')::boolean,FALSE) AS is_in_play,"+
    "e.provider_payload->'liveStatus'->>'generatedAt' AS source_updated_at,"+
    "EXISTS(SELECT 1 FROM sportsbook_internal_betstops b "+
    "WHERE b.provider_event_id=e.provider_event_id AND b.active=TRUE) AS betstop_active,"+
    "COALESCE((SELECT json_agg(json_build_object('eventType',t.event_type,'period',t.period,"+
    "'occurredAt',t.occurred_at,'description',t.description) ORDER BY t.occurred_at DESC) "+
    "FROM (SELECT event_type,payload->>'period' AS period,occurred_at,description "+
    "FROM sportsbook_soccer_v4_timeline_events "+
    "WHERE provider_event_id=e.provider_event_id "+
    "ORDER BY occurred_at DESC NULLS LAST LIMIT 8) t),'[]'::json) AS timeline "+
    "FROM sportsbook_v2_events e "+
    "WHERE e.sport_id='sr:sport:1' "+
    "AND lower(e.event_status) IN ('started','live','inprogress','in_progress','1st_period','2nd_period','halftime','paused') "+
    "AND e.scheduled_at>=now()-interval '6 hours' AND e.scheduled_at<=now()+interval '1 hour' "+
    "AND e.provider_payload ? 'liveStatus' "+
    "ORDER BY e.scheduled_at DESC LIMIT 100"
  );
  const events=rows.map(row=>mapInternalLiveSnapshotRow(row,now));
  return {
    fetchedAt:new Date(now).toISOString(),events,bettable:false,
    freshnessPolicy:"STALE_AFTER_180_MINUTES"
  };
}
