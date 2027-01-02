import { tx } from "./db.js";

const PROVIDER_PRODUCT = "oddscomparison-regular-v1";
const EVENT_BATCH_SIZE = 500;
const MARKET_BATCH_SIZE = 500;
const PRICE_BATCH_SIZE = 1000;

function regularLineKey(value,maxAbs=20) {
  if(value===null||value===undefined||value==="")return null;
  const line=Number(value);
  if(!Number.isFinite(line)||Math.abs(line)>maxAbs||Math.abs(line*4-Math.round(line*4))>1e-8)return null;
  return Number(line.toFixed(4)).toString();
}
function isSupportedRegularMarket(market) {
  if(market?.providerProduct!==PROVIDER_PRODUCT)return false;
  const id=String(market.id??"");
  const period=market.periodCode;
  const line=market.lineValue==null?null:regularLineKey(market.lineValue,id==="5"?4:20);
  if(id==="102")return market.name==="1x2_half_time"&&period==="HT"&&line===null&&market.key==="regular-v1:102|1x2_half_time";
  if(id==="2")return market.name==="3way"&&period==="FT"&&line===null&&market.key==="regular-v1:2|3way";
  if(id==="3")return market.name==="total"&&period==="FT"&&line!==null&&market.key==="regular-v1:3|total|total="+line;
  if(id==="5")return market.name==="asian_handicap"&&period==="FT"&&line!==null&&market.key==="regular-v1:5|asian_handicap|handicap="+line;
  return false;
}
async function insertJsonBatches(client,sql,rows,batchSize) {
  for(let offset=0;offset<rows.length;offset+=batchSize) {
    await client.query(sql,[JSON.stringify(rows.slice(offset,offset+batchSize))]);
  }
}

const EVENT_INSERT_SQL =
  "INSERT INTO sportsbook_v2_events("+
  "provider_event_id,sport_id,competition_id,competition_name,scheduled_at,event_status,"+
  "home_name,away_name,snapshot_at,provider_payload,updated_at) "+
  "SELECT x.provider_event_id,x.sport_id,x.competition_id,x.competition_name,x.scheduled_at,"+
  "x.event_status,x.home_name,x.away_name,x.snapshot_at,x.provider_payload,now() "+
  "FROM jsonb_to_recordset($1::jsonb) AS x("+
  "provider_event_id text,sport_id text,competition_id text,competition_name text,"+
  "scheduled_at timestamptz,event_status text,home_name text,away_name text,"+
  "snapshot_at timestamptz,provider_payload jsonb) "+
  "ON CONFLICT(provider_event_id) DO UPDATE SET "+
  "competition_id=COALESCE(sportsbook_v2_events.competition_id,excluded.competition_id),"+
  "competition_name=COALESCE(sportsbook_v2_events.competition_name,excluded.competition_name),"+
  "scheduled_at=COALESCE(sportsbook_v2_events.scheduled_at,excluded.scheduled_at),"+
  "home_name=COALESCE(sportsbook_v2_events.home_name,excluded.home_name),"+
  "away_name=COALESCE(sportsbook_v2_events.away_name,excluded.away_name),"+
  "provider_payload=sportsbook_v2_events.provider_payload || "+
  "jsonb_build_object('regularV1',excluded.provider_payload->'regularV1'),updated_at=now()";

const MARKET_INSERT_SQL =
  "INSERT INTO sportsbook_v2_markets("+
  "provider_event_id,provider_market_key,provider_market_id,market_name,"+
  "is_live,is_active,snapshot_at,provider_generated_at,provider_payload) "+
  "SELECT x.provider_event_id,x.provider_market_key,x.provider_market_id,x.market_name,"+
  "x.is_live,TRUE,x.snapshot_at,x.provider_generated_at,x.provider_payload "+
  "FROM jsonb_to_recordset($1::jsonb) AS x("+
  "provider_event_id text,provider_market_key text,provider_market_id text,market_name text,"+
  "is_live boolean,snapshot_at timestamptz,provider_generated_at timestamptz,provider_payload jsonb) "+
  "ON CONFLICT(provider_event_id,provider_market_key) DO UPDATE SET "+
  "market_name=excluded.market_name,is_live=excluded.is_live,is_active=TRUE,"+
  "snapshot_at=excluded.snapshot_at,provider_generated_at=excluded.provider_generated_at,"+
  "provider_payload=excluded.provider_payload";

const PRICE_INSERT_SQL =
  "INSERT INTO sportsbook_v2_prices("+
  "provider_event_id,provider_market_key,provider_market_id,provider_book_id,provider_book_name,"+
  "provider_selection_key,provider_outcome_id,field_id,outcome_type,outcome_name,"+
  "odds_decimal,opening_odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload) "+
  "SELECT x.provider_event_id,x.provider_market_key,x.provider_market_id,x.provider_book_id,"+
  "x.provider_book_name,x.provider_selection_key,x.provider_outcome_id,x.field_id,x.outcome_type,"+
  "x.outcome_name,x.odds_decimal,x.opening_odds_decimal,x.line_value,TRUE,x.source_updated_at,"+
  "x.received_at,x.provider_payload "+
  "FROM jsonb_to_recordset($1::jsonb) AS x("+
  "provider_event_id text,provider_market_key text,provider_market_id text,provider_book_id text,"+
  "provider_book_name text,provider_selection_key text,provider_outcome_id text,field_id text,"+
  "outcome_type text,outcome_name text,odds_decimal numeric,opening_odds_decimal numeric,"+
  "line_value text,source_updated_at timestamptz,received_at timestamptz,provider_payload jsonb) "+
  "ON CONFLICT(provider_event_id,provider_market_key,provider_book_id,provider_selection_key) "+
  "DO UPDATE SET provider_book_name=excluded.provider_book_name,"+
  "provider_outcome_id=excluded.provider_outcome_id,field_id=excluded.field_id,"+
  "outcome_type=excluded.outcome_type,outcome_name=excluded.outcome_name,"+
  "odds_decimal=excluded.odds_decimal,opening_odds_decimal=excluded.opening_odds_decimal,"+
  "line_value=excluded.line_value,is_active=TRUE,source_updated_at=excluded.source_updated_at,"+
  "received_at=excluded.received_at,provider_payload=excluded.provider_payload";

export async function persistRegularV1Snapshot(
  events,
  snapshotAt = new Date().toISOString(),
  { complete = false, scopes = [], allowPartial = false, transaction = tx } = {}
) {
  const validComplete=complete===true&&Array.isArray(scopes)&&scopes.length>0;
  const validPartial=complete===false&&allowPartial===true&&Array.isArray(scopes)&&scopes.length===0;
  if ((!validComplete&&!validPartial) || !Array.isArray(events)) {
    throw new Error("REGULAR_V1_SNAPSHOT_INCOMPLETE");
  }
  const fetchedAt = new Date(snapshotAt);
  if (!Number.isFinite(fetchedAt.getTime())) throw new Error("REGULAR_V1_SNAPSHOT_TIMESTAMP_INVALID");
  const fetchedAtIso=fetchedAt.toISOString();

  const normalizedScopes = new Map();
  for (const scope of scopes) {
    if (scope?.sportId !== "sr:sport:1" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(scope.date)) ||
        !Array.isArray(scope.ids) ||
        scope.ids.some(id => typeof id !== "string" || !/^sr:sport_event:\d+$/.test(id))) {
      throw new Error("REGULAR_V1_SNAPSHOT_SCOPE_INVALID");
    }
    normalizedScopes.set(scope.date, {
      sportId: scope.sportId,
      date: scope.date,
      ids: [...new Set(scope.ids)]
    });
  }

  const eventRowsById=new Map();
  const marketRowsByKey=new Map();
  const priceRowsByKey=new Map();

  for(const event of events) {
    if(typeof event?.id!=="string"||!/^sr:sport_event:\d+$/.test(event.id)||
       event.sportId!=="sr:sport:1"||typeof event.scheduled!=="string") {
      throw new Error("REGULAR_V1_EVENT_INVALID");
    }
    const regularPayload={
      source:PROVIDER_PRODUCT,feedDate:event.marketFeedDate,
      startTimeConfirmed:event.startTimeConfirmed===true,
      replacedBy:event.replacedBy??null,scheduled:event.scheduled,
      eventStatus:event.status,home:event.home??null,away:event.away??null,
      competitionId:event.competitionId??null,competition:event.competition??null,
      feedGeneratedAt:event.feedGeneratedAt??null
    };
    eventRowsById.set(event.id,{
      provider_event_id:event.id,sport_id:event.sportId,
      competition_id:event.competitionId==null?null:String(event.competitionId),
      competition_name:event.competition??null,scheduled_at:event.scheduled,
      event_status:event.status||"unknown",home_name:event.home??null,
      away_name:event.away??null,snapshot_at:fetchedAtIso,
      provider_payload:{regularV1:regularPayload}
    });

    for(const market of event.markets||[]) {
      if(!isSupportedRegularMarket(market)||!Array.isArray(market.books)||market.books.length===0) {
        throw new Error("REGULAR_V1_MARKET_CONTRACT_INVALID");
      }
      const marketPayload={
        ...market,providerProduct:PROVIDER_PRODUCT,
        periodCode:market.periodCode,lineValue:market.lineValue??null,
        specifiers:market.specifiers??""
      };
      const marketRow={
        provider_event_id:event.id,provider_market_key:market.key,
        provider_market_id:String(market.id),market_name:market.name,
        is_live:market.live!==false,snapshot_at:fetchedAtIso,
        provider_generated_at:market.providerGeneratedAt??null,
        provider_payload:marketPayload
      };
      marketRowsByKey.set(JSON.stringify([event.id,market.key]),marketRow);

      for(const book of market.books) {
        if(typeof book?.id!=="string"||!book.id||!Array.isArray(book.outcomes)) {
          throw new Error("REGULAR_V1_BOOK_CONTRACT_INVALID");
        }
        for(const outcome of book.outcomes) {
          const odds=Number(outcome?.oddsDecimal);
          if(!Number.isFinite(odds)||odds<=1)continue;
          if(typeof outcome.selectionKey!=="string"||!outcome.selectionKey||
             outcome.fieldId==null||typeof outcome.type!=="string") {
            throw new Error("REGULAR_V1_PRICE_CONTRACT_INVALID");
          }
          const fieldId=String(outcome.fieldId);
          const priceRow={
            provider_event_id:event.id,provider_market_key:market.key,
            provider_market_id:String(market.id),provider_book_id:book.id,
            provider_book_name:book.name??null,provider_selection_key:outcome.selectionKey,
            provider_outcome_id:fieldId,field_id:fieldId,
            outcome_type:outcome.type,outcome_name:outcome.name??null,
            odds_decimal:odds,
            opening_odds_decimal:outcome.openingOddsDecimal==null?null:Number(outcome.openingOddsDecimal),
            line_value:outcome.line==null?null:String(outcome.line),
            source_updated_at:market.providerGeneratedAt??null,
            received_at:fetchedAtIso,provider_payload:outcome
          };
          priceRowsByKey.set(JSON.stringify([event.id,market.key,book.id,outcome.selectionKey]),priceRow);
        }
      }
    }
  }

  const eventRows=[...eventRowsById.values()];
  const marketRows=[...marketRowsByKey.values()];
  const priceRows=[...priceRowsByKey.values()];
  const eventIds=eventRows.map(row=>row.provider_event_id);

  await transaction(async client => {
    if(eventRows.length)await insertJsonBatches(client,EVENT_INSERT_SQL,eventRows,EVENT_BATCH_SIZE);
    if(eventIds.length) {
      await client.query(
        "UPDATE sportsbook_v2_markets SET is_active=FALSE WHERE provider_event_id=ANY($1::text[]) AND provider_market_key LIKE 'regular-v1:%'",
        [eventIds]
      );
      await client.query(
        "UPDATE sportsbook_v2_prices SET is_active=FALSE WHERE provider_event_id=ANY($1::text[]) AND provider_market_key LIKE 'regular-v1:%'",
        [eventIds]
      );
    }
    if(marketRows.length)await insertJsonBatches(client,MARKET_INSERT_SQL,marketRows,MARKET_BATCH_SIZE);
    if(priceRows.length)await insertJsonBatches(client,PRICE_INSERT_SQL,priceRows,PRICE_BATCH_SIZE);

    for(const scope of normalizedScopes.values()) {
      await client.query(
        "UPDATE sportsbook_v2_markets m SET is_active=FALSE "+
        "FROM sportsbook_v2_events e WHERE e.provider_event_id=m.provider_event_id "+
        "AND e.sport_id=$1 AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at) "+
        ">= ($2::date::timestamp AT TIME ZONE 'UTC') "+
        "AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at) "+
        "< (($2::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC') "+
        "AND m.provider_market_key LIKE 'regular-v1:%' "+
        "AND NOT (e.provider_event_id = ANY($3::text[]))",
        [scope.sportId,scope.date,scope.ids]
      );
      await client.query(
        "UPDATE sportsbook_v2_prices p SET is_active=FALSE "+
        "FROM sportsbook_v2_events e WHERE e.provider_event_id=p.provider_event_id "+
        "AND e.sport_id=$1 AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at) "+
        ">= ($2::date::timestamp AT TIME ZONE 'UTC') "+
        "AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at) "+
        "< (($2::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC') "+
        "AND p.provider_market_key LIKE 'regular-v1:%' "+
        "AND NOT (e.provider_event_id = ANY($3::text[]))",
        [scope.sportId,scope.date,scope.ids]
      );
    }

    // Only a complete, fully paginated date snapshot may promote mapping
    // evidence. Partial snapshots must never turn an incomplete provider feed
    // into a VERIFIED settlement contract.
    if(validComplete){
      const promoters=await client.query(`
        SELECT
          to_regprocedure('public.activate_observed_regular_v1_ht_mappings()') IS NOT NULL AS ht_available,
          to_regprocedure('public.activate_observed_regular_v1_ft_mappings()') IS NOT NULL AS ft_available
      `);
      if(promoters.rows?.[0]?.ht_available===true) {
        await client.query("SELECT public.activate_observed_regular_v1_ht_mappings()");
      }
      if(promoters.rows?.[0]?.ft_available===true) {
        await client.query("SELECT public.activate_observed_regular_v1_ft_mappings()");
      }
    }
  });

  return {events:eventRows.length,markets:marketRows.length,prices:priceRows.length};
}

export async function persistRegularV1PartialSnapshot(events,snapshotAt=new Date().toISOString(),{transaction=tx}={}) {
  return persistRegularV1Snapshot(events,snapshotAt,{
    complete:false,scopes:[],allowPartial:true,transaction
  });
}
