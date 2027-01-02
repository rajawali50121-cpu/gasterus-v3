import { normalizeSportEventId } from "./results.js";

export function normalizeSoccerV4LiveStatus(status,generatedAt=null) {
  const source=status&&typeof status==="object"?status:{};
  const hasStatus=(typeof source.status==="string"&&source.status.trim().length>0)||
    (typeof source.match_status==="string"&&source.match_status.trim().length>0)||
    source.home_score!=null||source.away_score!=null||
    source.home_normaltime_score!=null||source.away_normaltime_score!=null||
    (Array.isArray(source.period_scores)&&source.period_scores.length>0)||
    (source.clock&&typeof source.clock==="object")||
    (source.match_situation&&typeof source.match_situation==="object");
  if(!hasStatus)return null;
  const timestamp=typeof generatedAt==="string"&&Number.isFinite(Date.parse(generatedAt))
    ?new Date(generatedAt).toISOString():null;
  return {
    status:typeof source.status==="string"?source.status.trim().toLowerCase():"",
    matchStatus:typeof source.match_status==="string"?source.match_status.trim().toLowerCase():null,
    isInPlay:["started","live","suspended","interrupted"].includes(
      String(source.status??source.match_status??"").trim().toLowerCase()
    ),
    homeScore:source.home_normaltime_score??source.home_score??null,
    awayScore:source.away_normaltime_score??source.away_score??null,
    totalHomeScore:source.home_score??null,
    totalAwayScore:source.away_score??null,
    periodScores:Array.isArray(source.period_scores)?source.period_scores:[],
    clock:source.clock&&typeof source.clock==="object"?source.clock:null,
    winnerId:source.winner_id??null,
    matchSituation:source.match_situation&&typeof source.match_situation==="object"
      ?source.match_situation:null,
    decidedByFederation:source.decided_by_fed===true,
    scoutAbandoned:source.scout_abandoned===true,
    generatedAt:timestamp
  };
}

export function normalizeSoccerV4TimelineEventMetadata(item) {
  const event=item?.sport_event??item?.sport_event_timeline??
    item?.sport_event_timeline_delta??item??{};
  return {
    replacedBy:normalizeSportEventId(event?.replaced_by),
    startTimeConfirmed:typeof event?.start_time_confirmed==="boolean"?event.start_time_confirmed:null,
    dateConfirmed:typeof event?.date_confirmed==="boolean"?event.date_confirmed:null
  };
}

export function normalizeSoccerV4TimelineItems(body) {
  const rows = Array.isArray(body?.sport_event_timelines) ? body.sport_event_timelines
    : Array.isArray(body?.sport_event_timeline_deltas) ? body.sport_event_timeline_deltas
    : [];
  return rows.map(item => {
    const eventId = normalizeSportEventId(
      item?.sport_event_timeline_delta?.id || item?.sport_event?.id ||
      item?.sport_event_timeline?.id || item?.id
    );
    const timeline = Array.isArray(item?.timeline) ? item.timeline
      : Array.isArray(item?.sport_event_timeline_delta?.timeline) ? item.sport_event_timeline_delta.timeline
      : Array.isArray(item?.sport_event_timeline?.timeline) ? item.sport_event_timeline.timeline
      : [];
    return {
      eventId,item,timeline,
      status:item?.sport_event_status||item?.sport_event_timeline_delta?.sport_event_status||item?.sport_event_timeline?.sport_event_status||{}
    };
  }).filter(row => row.eventId);
}

export function classifySoccerV4TimelineIncident(event) {
  const type = String(event?.type || "").toLowerCase();
  const description = String(event?.description || "").toLowerCase();
  const card = String(event?.card_description || "").toLowerCase();
  const method = String(event?.method || "").toLowerCase();
  const commentary = Array.isArray(event?.commentaries)
    ? event.commentaries.map(item => String(item?.text || "")).join(" ").toLowerCase()
    : String(event?.commentary?.text || "").toLowerCase();

  // A VAR completion marker records the review outcome but is not a new
  // incident and must never create another active market suspension.
  if (type === "video_assistant_referee_over") return null;

  if (["goal","own_goal","goal_scored"].includes(type)) {
    return { incidentType:"GOAL",reason:"Soccer v4 timeline: "+type };
  }
  if (["penalty_awarded","penalty","penalty_kick"].includes(type) ||
      method === "penalty" || description === "penalty" ||
      (type === "video_assistant_referee" && commentary.includes("penalty"))) {
    return { incidentType:"PENALTY",reason:"Soccer v4 timeline: "+type+" "+description };
  }
  if (["red_card","yellow_red_card","second_yellow"].includes(type) ||
      description === "red_card" ||
      (type === "card" && (/red|second_yellow/.test(card)||
        ["red_card","yellow_red_card","second_yellow"].includes(description))) ||
      (type === "video_assistant_referee" && (description === "red_card" || commentary.includes("red card")))) {
    return { incidentType:"RED_CARD",reason:"Soccer v4 timeline: "+type+" "+(description||card) };
  }
  // The opening VAR event suspends markets. The *_over event is only a
  // review-completion marker and must not create a second active betstop.
  if (type === "video_assistant_referee") {
    return { incidentType:"VAR",reason:"Soccer v4 timeline: VAR "+(description||"review") };
  }
  if (["no_goal","no_penalty","no_red_card"].includes(description)) {
    return { incidentType:"VAR",reason:"Soccer v4 timeline: VAR "+description };
  }
  if (/danger|unknown_incident|other_dangerous/.test(type) ||
      /dangerous incident|dangerous situation/.test(commentary)) {
    return { incidentType:"UNKNOWN_INCIDENT",reason:"Soccer v4 timeline: unclassified dangerous incident "+type };
  }
  return null;
}

export function classifySoccerV4MatchSituation(status) {
  const situation = status?.match_situation || {};
  if (String(situation.status || "").toLowerCase() !== "dangerous") return null;
  return {
    incidentType:"UNKNOWN_INCIDENT",
    reason:"Soccer v4 match situation is dangerous"
  };
}
