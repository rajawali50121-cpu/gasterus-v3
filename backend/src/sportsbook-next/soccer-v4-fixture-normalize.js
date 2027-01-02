import { normalizeSportEventId } from "./results.js";

/**
 * Maps a Soccer v4 Daily Schedules item into GASTERUS' canonical fixture
 * shape using the documented start_time_confirmed and date_confirmed flags.
 */
const SOCCER_V4_EVENT_STATUSES = new Set([
  "not_started","started","live","postponed","suspended","delayed",
  "interrupted","cancelled","ended","closed","abandoned"
]);

export function normalizeSoccerV4EventStatus(value,{fallback=null}={}){
  const status=typeof value==="string"?value.trim().toLowerCase():"";
  if(!status)return fallback;
  if(!SOCCER_V4_EVENT_STATUSES.has(status))return null;
  return status==="live"?"started":status;
}

export function isSoccerV4InPlayStatus(status) {
  return ["started","live","suspended","interrupted"].includes(
    typeof status==="string"?status.trim().toLowerCase():""
  );
}

export function normalizeSoccerV4FixtureItem(item){
  const event=item?.sport_event;
  const context=event?.sport_event_context||{};
  const status=item?.sport_event_status||{};
  const competitors=Array.isArray(event?.competitors)?event.competitors:[];
  const home=competitors.find(value=>String(value?.qualifier).toLowerCase()==="home");
  const away=competitors.find(value=>String(value?.qualifier).toLowerCase()==="away");
  const eventId=normalizeSportEventId(event?.id);
  const scheduledAt=event?.start_time;
  if(!eventId||!scheduledAt||!Number.isFinite(Date.parse(scheduledAt))||!home?.name||!away?.name)return null;
  const eventStatus=normalizeSoccerV4EventStatus(status.status,{fallback:"not_started"})??"unknown";
  const isInPlay=isSoccerV4InPlayStatus(eventStatus);
  const startTimeConfirmed=event.start_time_confirmed===true;
  const dateConfirmed=event.date_confirmed===true;
  const replacedBy=normalizeSportEventId(event.replaced_by);
  return {
    eventId,scheduledAt:new Date(scheduledAt).toISOString(),
    sportId:context?.sport?.id||"sr:sport:1",
    competitionId:context?.competition?.id||context?.season?.competition_id||null,
    competitionName:context?.competition?.name||context?.season?.name||context?.category?.name||"Kompetisi belum tersedia",
    eventStatus,isInPlay,homeName:String(home.name),awayName:String(away.name),
    startTimeConfirmed,dateConfirmed,replacedBy,
    payload:{
      ...item,isInPlay,startTimeConfirmed,dateConfirmed,
      ...(replacedBy?{replacedBy}:{}),
      fixtureSource:"sportradar-soccer-v4"
    }
  };
}
