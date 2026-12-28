import { normalizeSportEventId } from "./results.js";
import { splitAsianHandicapLine } from "./asian-handicap.js";

const OUTCOME_TYPES = new Set(["home", "draw", "away", "over", "under"]);
const MARKET_ID = 102;
const MARKET_NAME = "1x2_half_time";
const PROVIDER_PRODUCT = "oddscomparison-regular-v1";
const MARKET_KEY = "regular-v1:102|1x2_half_time";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOT_AGE_MS = 78 * 60 * 60 * 1000;

function validTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function isRemoved(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function regularV1MarketArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) return [value];
  throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
}

function formatRegularLine(value,maxAbs=20) {
  if(value===null||value===undefined)return null;
  const text=typeof value==="string"?value.trim():null;
  const number=typeof value==="number"?value:
    text!==null&&/^[+-]?(?:[0-9]+([.][0-9]*)?|[.][0-9]+)$/.test(text)?Number(text):NaN;
  if(!Number.isFinite(number)||Math.abs(number)>maxAbs||
     Math.abs(number*4-Math.round(number*4))>1e-8)return null;
  return Number(number.toFixed(4)).toString();
}
function parseRegularLine(value,maxAbs=20) {
  const formatted=formatRegularLine(value,maxAbs);
  return formatted===null?null:Number(formatted);
}
function parseRegularDecimal(value) {
  const text=typeof value==="string"?value.trim():null;
  const number=typeof value==="number"?value:
    text!==null&&/^[0-9]+(?:[.][0-9]+)?$/.test(text)?Number(text):NaN;
  return Number.isFinite(number)?number:null;
}

function normalizedRegularOutcome(outcome,type,lineValue,lineKind,{allowNegativeFieldId=false}={}) {
  const rawFieldId=outcome?.odds_field_id;
  const fieldId=typeof rawFieldId==="number"?rawFieldId:
    typeof rawFieldId==="string"&&(allowNegativeFieldId?/^-?[0-9]+$/:/^[0-9]+$/).test(rawFieldId.trim())?Number(rawFieldId.trim()):NaN;
  const odds=parseRegularDecimal(outcome?.odds);
  const openingOdds=parseRegularDecimal(outcome?.opening_odds);
  if(!Number.isSafeInteger(fieldId)||fieldId===0||(!allowNegativeFieldId&&fieldId<0)||odds===null||odds<=1||odds>1000)return null;
  const lineKey=lineValue===null||lineValue===undefined
    ? "" : "|"+lineKind+"="+formatRegularLine(lineValue);
  return {
    id:String(fieldId),type,
    name:typeof outcome?.name==="string"&&outcome.name.trim()?outcome.name.trim():type,
    fieldId:String(fieldId),
    selectionKey:"field:"+fieldId+"|"+type+lineKey,
    oddsDecimal:odds,
    openingOddsDecimal:openingOdds!==null&&openingOdds>1&&openingOdds<=1000?openingOdds:null,
    line:lineValue===null||lineValue===undefined?null:Number(lineValue),
    removed:false
  };
}
function makeRegularMarket(market,definition,{lineValue=null,lineKind=null,books,feedGeneratedAt,fetchedAt,status}) {
  const generatedAt=validTimestamp(feedGeneratedAt);
  const updatedAt=validTimestamp(market.last_updated);
  const lineText=lineValue===null?"":"|"+lineKind+"="+formatRegularLine(lineValue);
  const specifiers=lineValue===null
    ? (typeof market.specifiers==="string"?market.specifiers:"")
    : lineKind+"="+formatRegularLine(lineValue);
  return {
    id:String(definition.id),
    key:definition.key+lineText,
    name:definition.name,
    marketCode:definition.marketCode,
    providerProduct:PROVIDER_PRODUCT,
    periodCode:definition.periodCode,
    providerMarketId:String(definition.id),
    providerTimestampRequired:true,
    providerGeneratedAt:generatedAt,
    providerTimestampSource:"response.generated_at",
    providerGeneratedAtInvalid:!generatedAt,
    lastUpdated:updatedAt,
    responseGeneratedAt:generatedAt,
    live:false,
    isInPlay:false,
    marketSnapshotAt:fetchedAt,
    lineValue:lineValue===null?null:Number(lineValue),
    ...(lineKind==="handicap"&&lineValue!==null
      ?{lineParts:splitAsianHandicapLine(lineValue)}:{}),
    specifiers,
    books
  };
}
function normalizeFixedRegularMarket(market,definition,context) {
  if(!Array.isArray(market.books))throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
  const books=market.books.flatMap(book=>{
    if(!book?.id||isRemoved(book.removed))return [];
    if(!Array.isArray(book.outcomes))throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
    const byType=new Map();
    const seenTypes=new Set();
    let ambiguous=false;
    for(const outcome of book.outcomes){
      if(isRemoved(outcome?.removed))continue;
      const type=typeof outcome?.type==="string"?outcome.type.toLowerCase():"";
      if(!definition.selectionTypes.includes(type))continue;
      if(seenTypes.has(type)){ambiguous=true;break;}
      seenTypes.add(type);
      const normalized=normalizedRegularOutcome(outcome,type,null,null);
      if(normalized)byType.set(type,normalized);
    }
    if(ambiguous||definition.selectionTypes.some(type=>!byType.has(type)))return [];
    return [{id:book.id,name:book.name??null,removed:false,
      outcomes:definition.selectionTypes.map(type=>byType.get(type))}];
  });
  return books.length?[makeRegularMarket(market,definition,{...context,books})]:[];
}
function normalizeEnumeratedRegularMarket(market,definition,context) {
  if(!Array.isArray(market.books))throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
  const books=market.books.flatMap(book=>{
    if(!book?.id||isRemoved(book.removed))return [];
    if(!Array.isArray(book.outcomes))throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
    const outcomes=new Map();
    let ambiguous=false;
    for(const outcome of book.outcomes){
      if(isRemoved(outcome?.removed))continue;
      const type=typeof outcome?.type==="string"?outcome.type.trim().toLowerCase():"";
      if(!definition.isValidOutcome(type))continue;
      if(outcomes.has(type)){ambiguous=true;break;}
      const normalized=normalizedRegularOutcome(outcome,type,null,null,{
        allowNegativeFieldId:definition.allowNegativeFieldId===true
      });
      if(normalized)outcomes.set(type,normalized);
    }
    if(ambiguous||outcomes.size===0)return [];
    return [{id:book.id,name:book.name??null,removed:false,
      outcomes:[...outcomes.values()]}];
  });
  return books.length?[makeRegularMarket(market,definition,{...context,books})]:[];
}

function normalizeTotalRegularMarket(market,definition,context) {
  if(!Array.isArray(market.books))throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
  const lineGroups=new Map();
  for(const book of market.books){
    if(!book?.id||isRemoved(book.removed))continue;
    if(!Array.isArray(book.outcomes))throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
    const byLine=new Map();
    const seenByLine=new Map();
    const ambiguousLines=new Set();
    for(const outcome of book.outcomes){
      if(isRemoved(outcome?.removed))continue;
      const type=typeof outcome?.type==="string"?outcome.type.toLowerCase():"";
      if(!definition.selectionTypes.includes(type))continue;
      const line=parseRegularLine(outcome.total??outcome.line);
      if(line===null)continue;
      const lineKey=formatRegularLine(line);
      if(!byLine.has(lineKey))byLine.set(lineKey,new Map());
      if(!seenByLine.has(lineKey))seenByLine.set(lineKey,new Set());
      const seenTypes=seenByLine.get(lineKey);
      if(seenTypes.has(type)){ambiguousLines.add(lineKey);continue;}
      seenTypes.add(type);
      const normalized=normalizedRegularOutcome(outcome,type,line,"total");
      if(normalized)byLine.get(lineKey).set(type,normalized);
    }
    for(const [lineKey,byType] of byLine){
      if(ambiguousLines.has(lineKey)||definition.selectionTypes.some(type=>!byType.has(type)))continue;
      const lineValue=Number(lineKey);
      if(!lineGroups.has(lineKey))lineGroups.set(lineKey,{lineValue,books:[]});
      lineGroups.get(lineKey).books.push({
        id:book.id,name:book.name??null,removed:false,
        outcomes:definition.selectionTypes.map(type=>byType.get(type))
      });
    }
  }
  return [...lineGroups.values()].map(group=>makeRegularMarket(market,definition,{
    ...context,lineValue:group.lineValue,lineKind:"total",books:group.books
  }));
}
function normalizeAsianHandicapRegularMarket(market,definition,context) {
  if(!Array.isArray(market.books))throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
  const lineGroups=new Map();
  for(const book of market.books){
    if(!book?.id||isRemoved(book.removed))continue;
    if(!Array.isArray(book.outcomes))throw new Error("SPORTRADAR_REGULAR_V1_OUTCOMES_SHAPE_INVALID");
    // Market id 5 is also labelled "handicap" by the provider for some
    // three-way handicap contracts. Never reinterpret a HOME/DRAW/AWAY market
    // as two-way Asian Handicap merely because it shares the provider ID.
    if(book.outcomes.some(outcome=>!isRemoved(outcome?.removed)&&
      String(outcome?.type||"").toLowerCase()==="draw"))continue;
    const byAbsoluteLine=new Map();
    const seenByLine=new Map();
    const ambiguousLines=new Set();
    for(const outcome of book.outcomes){
      if(isRemoved(outcome?.removed))continue;
      const type=typeof outcome?.type==="string"?outcome.type.toLowerCase():"";
      if(!definition.selectionTypes.includes(type))continue;
      const line=parseRegularLine(outcome.handicap??outcome.line,4);
      if(line===null)continue;
      const absoluteKey=formatRegularLine(Math.abs(line));
      if(!byAbsoluteLine.has(absoluteKey))byAbsoluteLine.set(absoluteKey,new Map());
      if(!seenByLine.has(absoluteKey))seenByLine.set(absoluteKey,new Set());
      const seenTypes=seenByLine.get(absoluteKey);
      if(seenTypes.has(type)){ambiguousLines.add(absoluteKey);continue;}
      seenTypes.add(type);
      byAbsoluteLine.get(absoluteKey).set(type,{outcome,line});
    }
    for(const [absoluteKey,pair] of byAbsoluteLine){
      if(ambiguousLines.has(absoluteKey))continue;
      const home=pair.get("home"),away=pair.get("away");
      if(!home||!away||Math.abs(home.line+away.line)>1e-8)continue;
      const homeLine=home.line;
      const marketLineKey=formatRegularLine(homeLine);
      const homeNormalized=normalizedRegularOutcome(home.outcome,"home",home.line,"handicap");
      const awayNormalized=normalizedRegularOutcome(away.outcome,"away",away.line,"handicap");
      if(!homeNormalized||!awayNormalized)continue;
      if(!lineGroups.has(marketLineKey))lineGroups.set(marketLineKey,{lineValue:homeLine,books:[]});
      lineGroups.get(marketLineKey).books.push({
        id:book.id,name:book.name??null,removed:false,
        outcomes:[homeNormalized,awayNormalized]
      });
    }
  }
  return [...lineGroups.values()].map(group=>makeRegularMarket(market,definition,{
    ...context,lineValue:group.lineValue,lineKind:"handicap",books:group.books
  }));
}
function adaptRegularV1EventItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SHAPE_INVALID");
  }
  const event=item.sport_event??item;
  const hasWrappedMarkets=Object.hasOwn(item,"sport_event_markets");
  if(hasWrappedMarkets&&(Object.hasOwn(item,"markets")||Object.hasOwn(event,"markets"))) {
    throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
  }
  let marketValue;
  if(hasWrappedMarkets){
    const wrapper=item.sport_event_markets;
    if(!wrapper||typeof wrapper!=="object"||Array.isArray(wrapper)||!Object.hasOwn(wrapper,"markets")){
      throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
    }
    marketValue=wrapper.markets;
  }else{
    marketValue=item.markets??event.markets??event.market;
  }
  return {
    sport_event:event,
    sport_event_context:item.sport_event_context??event.sport_event_context??null,
    markets:regularV1MarketArray(marketValue)
  };
}

function normalizeRegularV1Event(item,{sportId,date,feedGeneratedAt=null,fetchedAt}) {
  const event=item?.sport_event??item;
  if(!event||typeof event!=="object"||Array.isArray(event)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SHAPE_INVALID");
  }
  const eventId=normalizeSportEventId(event.id);
  if(!eventId)throw new Error("SPORTRADAR_REGULAR_V1_EVENT_ID_INVALID");
  const scheduled=typeof event.scheduled==="string"&&Number.isFinite(Date.parse(event.scheduled))
    ? new Date(event.scheduled).toISOString() : null;
  if(!scheduled)throw new Error("SPORTRADAR_REGULAR_V1_SCHEDULE_INVALID");
  if(!Array.isArray(item.markets))throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");

  const competitors=Array.isArray(event.competitors)?event.competitors:[];
  const home=competitors.find(value=>value?.qualifier==="home");
  const away=competitors.find(value=>value?.qualifier==="away");
  const context=item.sport_event_context??event.sport_event_context??{};
  const competition=context.competition??item.competition??event.competition??null;
  const season=context.season??item.season??event.season??null;
  const tournament=event.tournament??item.tournament??null;
  const category=context.category??item.category??event.category??null;
  const competitionName=typeof competition?.name==="string"&&competition.name.trim()
    ? competition.name.trim()
    : typeof tournament?.name==="string"&&tournament.name.trim()?tournament.name.trim()
      : typeof season?.name==="string"&&season.name.trim()?season.name.trim():null;
  const categoryName=typeof category?.name==="string"&&category.name.trim()?category.name.trim():null;
  const competitionLabel=competitionName&&categoryName&&
    competitionName.toLocaleLowerCase()!==categoryName.toLocaleLowerCase()
    ? categoryName+" · "+competitionName
    : competitionName??categoryName??"Kompetisi belum tersedia";
  const status=typeof event.status==="string"?event.status.toLowerCase():"unknown";
  const startTimeConfirmed=event.start_time_tbd===false;
  const replacedBy=event.replaced_by==null?null:normalizeSportEventId(event.replaced_by);
  if(event.replaced_by!=null&&!replacedBy)throw new Error("SPORTRADAR_REGULAR_V1_REPLACED_BY_INVALID");

  const contextForMarket={feedGeneratedAt,fetchedAt,status};
  const markets=item.markets.flatMap(market=>{
    if(!market||isRemoved(market.removed))return [];
    const marketId=String(market.odds_type_id??"");
    const marketName=typeof market.name==="string"?market.name.toLowerCase():"";
    const definition=({
      "2":{id:"2",name:"3way",key:"regular-v1:2|3way",marketCode:"SOCCER_1X2_3WAY",
        periodCode:"FT",selectionTypes:["home","draw","away"],startTimeConfirmed},
      "3":{id:"3",name:"total",key:"regular-v1:3|total",marketCode:"SOCCER_TOTALS_2WAY",
        periodCode:"FT",selectionTypes:["over","under"],startTimeConfirmed},
      "5":{id:"5",name:"asian_handicap",acceptedNames:["handicap","asian_handicap"],
        key:"regular-v1:5|asian_handicap",marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",
        periodCode:"FT",selectionTypes:["home","away"],startTimeConfirmed},
      "102":{id:"102",name:"1x2_half_time",key:MARKET_KEY,marketCode:"SOCCER_1X2_3WAY",
        periodCode:"HT",selectionTypes:["home","draw","away"],startTimeConfirmed},
      "106":{id:"106",name:"correct_score",key:"regular-v1:106|correct_score",
        marketCode:"SOCCER_CORRECT_SCORE",periodCode:"FT",
        isValidOutcome:type=>type==="others"||/^\d+-\d+$/.test(type),
        allowNegativeFieldId:true},
      "107":{id:"107",name:"ht_ft",key:"regular-v1:107|ht_ft",
        marketCode:"SOCCER_HALF_TIME_FULL_TIME",periodCode:"FT",
        isValidOutcome:type=>/^[12x]\/[12x]$/.test(type)}
    })[marketId];
    if(!definition||!(definition.acceptedNames??[definition.name]).includes(marketName))return [];
    if(!Array.isArray(market.books))throw new Error("SPORTRADAR_REGULAR_V1_BOOKS_SHAPE_INVALID");
    if(marketId==="3")return normalizeTotalRegularMarket(market,definition,contextForMarket);
    if(marketId==="5")return normalizeAsianHandicapRegularMarket(market,definition,contextForMarket);
    if(marketId==="106"||marketId==="107")return normalizeEnumeratedRegularMarket(market,definition,contextForMarket);
    return normalizeFixedRegularMarket(market,definition,contextForMarket);
  }).filter(market=>market.books.length>0);

  return {
    id:eventId,sportId,
    competitionId:competition?.id??season?.competition_id??tournament?.id??null,competition:competitionLabel,
    scheduled,status,startTimeConfirmed,replacedBy,
    home:home?.name??null,away:away?.name??null,
    marketFeedDate:date,marketSnapshotAt:fetchedAt,
    feedGeneratedAt:validTimestamp(feedGeneratedAt),providerProduct:PROVIDER_PRODUCT,markets
  };
}

/**
 * Strict Regular v1 parser. Only the documented sport_events root and
 * nested sport_event + markets shape are accepted; no Prematch v2 fallback.
 */
export function normalizeRegularV1DailySchedule(payload, sportId, date, fetchedAt = new Date().toISOString()) {
  if (sportId !== "sr:sport:1" || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    throw new TypeError("SPORTRADAR_REGULAR_V1_SCOPE_INVALID");
  }
  if (!payload || !Array.isArray(payload.sport_events)) {
    throw new Error("SPORTRADAR_REGULAR_V1_DAILY_SCHEDULE_SHAPE_INVALID");
  }
  return payload.sport_events.map(item => normalizeRegularV1Event(adaptRegularV1EventItem(item), {
    sportId, date, feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  }));
}

export function normalizeRegularV1SportEventMarkets(payload, fetchedAt = new Date().toISOString()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !payload.sport_event || typeof payload.sport_event !== "object" || Array.isArray(payload.sport_event)) {
    throw new Error("SPORTRADAR_REGULAR_V1_EVENT_MARKETS_SHAPE_INVALID");
  }
  let adapted;
  try {
    adapted = adaptRegularV1EventItem(payload);
  } catch (error) {
    if (error instanceof Error && /^SPORTRADAR_REGULAR_V1_[A-Z0-9_]+$/.test(error.message)) throw error;
    throw new Error("SPORTRADAR_REGULAR_V1_MARKETS_SHAPE_INVALID");
  }
  const scheduled = adapted.sport_event.scheduled;
  const eventDate = typeof scheduled === "string" ? scheduled.slice(0,10) : "";
  return normalizeRegularV1Event(adapted, {
    sportId:"sr:sport:1", date:eventDate,
    feedGeneratedAt:validTimestamp(payload.generated_at), fetchedAt
  });
}

export function buildRegularV1AggregateSnapshot({ sportId, daysAhead = 3, caches, now = Date.now() }) {
  if (sportId !== "sr:sport:1" || !Number.isSafeInteger(daysAhead) || daysAhead < 0 || daysAhead > 3 || !Array.isArray(caches) || !Number.isFinite(now)) {
    throw new TypeError("SPORTRADAR_REGULAR_V1_AGGREGATE_SCOPE_INVALID");
  }
  const expectedDates = Array.from({ length: daysAhead + 1 }, (_, offset) =>
    new Date(now + offset * DAY_MS).toISOString().slice(0, 10));
  const byDate = new Map();
  for (const cache of caches) {
    if (!cache || byDate.has(cache.date)) throw new Error("SPORTRADAR_REGULAR_V1_DATE_CACHE_DUPLICATE");
    const fetchedAtMs = Date.parse(String(cache.fetchedAt || ""));
    if (cache.complete !== true || cache.persisted !== true || cache.pagination?.complete !== true ||
        !Array.isArray(cache.events) || !Number.isFinite(fetchedAtMs) ||
        fetchedAtMs > now + 60_000 || now - fetchedAtMs > MAX_SNAPSHOT_AGE_MS) {
      throw new Error("SPORTRADAR_REGULAR_V1_DATE_CACHE_INVALID");
    }
    byDate.set(cache.date, cache);
  }
  if (expectedDates.some(date => !byDate.has(date)) || byDate.size !== expectedDates.length) {
    throw new Error("SPORTRADAR_REGULAR_V1_AGGREGATE_INCOMPLETE");
  }
  const events = new Map();
  for (const date of expectedDates) {
    for (const event of byDate.get(date).events) {
      if (!event || !/^sr:sport_event:\d+$/.test(String(event.id || "")) ||
          event.sportId !== sportId || event.marketFeedDate !== date) {
        throw new Error("SPORTRADAR_REGULAR_V1_EVENT_SCOPE_INVALID");
      }
      events.set(event.id, event);
    }
  }
  return {
    provider: "sportradar-odds-comparison-regular-v1",
    sportId,
    complete: true,
    fetchedAt: new Date(now).toISOString(),
    dates: expectedDates,
    pendingDates: [],
    events: [...events.values()]
  };
}

export const __regularV1Normalize = {
  MARKET_ID, MARKET_NAME, MARKET_KEY, PROVIDER_PRODUCT, validTimestamp, MAX_SNAPSHOT_AGE_MS
};
