import { normalizeSportEventId } from "./results.js";

/**
 * Maps a Soccer v4 Daily Schedules item into GASTERUS' canonical fixture
 * shape using the documented start_time_confirmed and date_confirmed flags.
 */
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
  const incoming=String(status.status||"not_started").toLowerCase();
  const eventStatus=incoming==="live"?"started":incoming==="ended"?"ended":incoming;
  const startTimeConfirmed=event.start_time_confirmed===true;
  const dateConfirmed=event.date_confirmed===true;
  const replacedBy=normalizeSportEventId(event.replaced_by);
  return {
    eventId,scheduledAt:new Date(scheduledAt).toISOString(),
    sportId:context?.sport?.id||"sr:sport:1",
    competitionId:context?.competition?.id||null,
    competitionName:context?.competition?.name||context?.category?.name||"Kompetisi belum tersedia",
    eventStatus,homeName:String(home.name),awayName:String(away.name),
    startTimeConfirmed,dateConfirmed,replacedBy,
    payload:{
      ...item,startTimeConfirmed,dateConfirmed,replacedBy,
      fixtureSource:"sportradar-soccer-v4"
    }
  };
}
