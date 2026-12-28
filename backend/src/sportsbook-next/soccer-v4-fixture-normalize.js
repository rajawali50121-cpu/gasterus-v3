import { normalizeSportEventId } from "./results.js";

/**
 * Maps a Soccer v4 Daily Schedules item into GASTERUS' canonical fixture
 * shape. Soccer v4's source field is start_time_tbd (true means TBD), not
 * start_time_confirmed.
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
  const startTimeTbd=event.start_time_tbd===true;
  const startTimeConfirmed=event.start_time_tbd===false;
  const replacedBy=normalizeSportEventId(event.replaced_by);
  return {
    eventId,scheduledAt:new Date(scheduledAt).toISOString(),
    sportId:context?.sport?.id||"sr:sport:1",
    competitionId:context?.competition?.id||null,
    competitionName:context?.competition?.name||context?.category?.name||"Kompetisi belum tersedia",
    eventStatus,homeName:String(home.name),awayName:String(away.name),
    startTimeConfirmed,startTimeTbd,replacedBy,
    payload:{
      ...item,startTimeConfirmed,startTimeTbd,replacedBy,
      fixtureSource:"sportradar-soccer-v4"
    }
  };
}
