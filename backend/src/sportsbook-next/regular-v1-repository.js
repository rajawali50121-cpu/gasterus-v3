import { tx } from "./db.js";

const PROVIDER_PRODUCT = "oddscomparison-regular-v1";

function regularLineKey(value) {
  if(value===null||value===undefined||value==="")return null;
  const line=Number(value);
  if(!Number.isFinite(line)||Math.abs(line)>4||Math.abs(line*4-Math.round(line*4))>1e-8)return null;
  return Number(line.toFixed(4)).toString();
}
function isSupportedRegularMarket(market) {
  if(market?.providerProduct!==PROVIDER_PRODUCT)return false;
  const id=String(market.id??"");
  const period=market.periodCode;
  const line=market.lineValue==null?null:regularLineKey(market.lineValue);
  if(id==="102")return market.name==="1x2_half_time"&&period==="HT"&&line===null&&market.key==="regular-v1:102|1x2_half_time";
  if(id==="2")return market.name==="3way"&&period==="FT"&&line===null&&market.key==="regular-v1:2|3way";
  if(id==="3")return market.name==="total"&&period==="FT"&&line!==null&&market.key==="regular-v1:3|total|total="+line;
  if(id==="5")return market.name==="asian_handicap"&&period==="FT"&&line!==null&&market.key==="regular-v1:5|asian_handicap|handicap="+line;
  return false;
}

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

  let eventCount = 0;
  let marketCount = 0;
  let priceCount = 0;

  await transaction(async client => {
    for (const event of events) {
      if (typeof event?.id !== "string" || !/^sr:sport_event:\d+$/.test(event.id) ||
          event.sportId !== "sr:sport:1" || typeof event.scheduled !== "string") {
        throw new Error("REGULAR_V1_EVENT_INVALID");
      }
      const regularPayload = {
        source: PROVIDER_PRODUCT,
        feedDate: event.marketFeedDate,
        startTimeConfirmed: event.startTimeConfirmed === true,
        replacedBy: event.replacedBy ?? null,
        scheduled: event.scheduled,
        eventStatus: event.status,
        home: event.home ?? null,
        away: event.away ?? null,
        competitionId: event.competitionId ?? null,
        competition: event.competition ?? null,
        feedGeneratedAt: event.feedGeneratedAt ?? null
      };

      // Shared event metadata is not replaced by Regular v1. This isolates
      // source-specific market/price writes while retaining the canonical SR ID.
      await client.query(`
        INSERT INTO sportsbook_v2_events(
          provider_event_id,sport_id,competition_id,competition_name,scheduled_at,event_status,
          home_name,away_name,snapshot_at,provider_payload,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,now())
        ON CONFLICT(provider_event_id) DO UPDATE SET
          competition_id=COALESCE(sportsbook_v2_events.competition_id,excluded.competition_id),
          competition_name=COALESCE(sportsbook_v2_events.competition_name,excluded.competition_name),
          scheduled_at=COALESCE(sportsbook_v2_events.scheduled_at,excluded.scheduled_at),
          home_name=COALESCE(sportsbook_v2_events.home_name,excluded.home_name),
          away_name=COALESCE(sportsbook_v2_events.away_name,excluded.away_name),
          provider_payload=sportsbook_v2_events.provider_payload ||
            jsonb_build_object('regularV1',excluded.provider_payload->'regularV1'),
          updated_at=now()
      `, [
        event.id,event.sportId,event.competitionId,event.competition,event.scheduled,
        event.status || "unknown",event.home,event.away,fetchedAt,
        JSON.stringify({ regularV1: regularPayload })
      ]);
      eventCount += 1;

      await client.query(
        "UPDATE sportsbook_v2_markets SET is_active=FALSE WHERE provider_event_id=$1 AND provider_market_key LIKE 'regular-v1:%'",
        [event.id]
      );
      await client.query(
        "UPDATE sportsbook_v2_prices SET is_active=FALSE WHERE provider_event_id=$1 AND provider_market_key LIKE 'regular-v1:%'",
        [event.id]
      );

      for (const market of event.markets || []) {
        if (!isSupportedRegularMarket(market) || !Array.isArray(market.books) || market.books.length===0) {
          throw new Error("REGULAR_V1_MARKET_CONTRACT_INVALID");
        }
        const marketPayload = {
          ...market,
          providerProduct: PROVIDER_PRODUCT,
          periodCode: market.periodCode,
          lineValue: market.lineValue ?? null,
          specifiers: market.specifiers ?? ""
        };
        await client.query(`
          INSERT INTO sportsbook_v2_markets(
            provider_event_id,provider_market_key,provider_market_id,market_name,
            is_live,is_active,snapshot_at,provider_generated_at,provider_payload
          ) VALUES($1,$2,$3,$4,$5,TRUE,$6,$7,$8::jsonb)
          ON CONFLICT(provider_event_id,provider_market_key) DO UPDATE SET
            market_name=excluded.market_name,is_live=excluded.is_live,is_active=TRUE,
            snapshot_at=excluded.snapshot_at,
            provider_generated_at=excluded.provider_generated_at,
            provider_payload=excluded.provider_payload
        `, [
          event.id,market.key,String(market.id),market.name,market.live !== false,fetchedAt,
          market.providerGeneratedAt ? new Date(market.providerGeneratedAt) : null,
          JSON.stringify(marketPayload)
        ]);
        marketCount += 1;

        for (const book of market.books || []) {
          for (const outcome of book.outcomes || []) {
            const odds = Number(outcome.oddsDecimal);
            if (!Number.isFinite(odds) || odds <= 1) continue;
            await client.query(`
              INSERT INTO sportsbook_v2_prices(
                provider_event_id,provider_market_key,provider_market_id,
                provider_book_id,provider_book_name,provider_selection_key,
                provider_outcome_id,field_id,outcome_type,outcome_name,
                odds_decimal,opening_odds_decimal,line_value,is_active,
                source_updated_at,received_at,provider_payload
              ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,TRUE,$14,$15,$16::jsonb)
              ON CONFLICT(provider_event_id,provider_market_key,provider_book_id,provider_selection_key)
              DO UPDATE SET
                provider_book_name=excluded.provider_book_name,
                provider_outcome_id=excluded.provider_outcome_id,
                field_id=excluded.field_id,
                outcome_type=excluded.outcome_type,
                outcome_name=excluded.outcome_name,
                odds_decimal=excluded.odds_decimal,
                opening_odds_decimal=excluded.opening_odds_decimal,
                line_value=excluded.line_value,
                is_active=TRUE,
                source_updated_at=excluded.source_updated_at,
                received_at=excluded.received_at,
                provider_payload=excluded.provider_payload
            `, [
              event.id,market.key,String(market.id),book.id,book.name,
              outcome.selectionKey,String(outcome.fieldId),String(outcome.fieldId),
              outcome.type,outcome.name,odds,outcome.openingOddsDecimal,outcome.line ?? null,
              market.providerGeneratedAt ? new Date(market.providerGeneratedAt) : null,
              fetchedAt,JSON.stringify(outcome)
            ]);
            priceCount += 1;
          }
        }
      }
    }

    // Scope reconciliation affects Regular v1 rows only. FT V2 rows with the
    // same provider_event_id are never deactivated by this worker.
    for (const scope of normalizedScopes.values()) {
      await client.query(`
        UPDATE sportsbook_v2_markets m SET is_active=FALSE
        FROM sportsbook_v2_events e
        WHERE e.provider_event_id=m.provider_event_id
          AND e.sport_id=$1
          AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at)
              >= ($2::date::timestamp AT TIME ZONE 'UTC')
          AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at)
              < (($2::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC')
          AND m.provider_market_key LIKE 'regular-v1:%'
          AND NOT (e.provider_event_id = ANY($3::text[]))
      `, [scope.sportId,scope.date,scope.ids]);
      await client.query(`
        UPDATE sportsbook_v2_prices p SET is_active=FALSE
        FROM sportsbook_v2_events e
        WHERE e.provider_event_id=p.provider_event_id
          AND e.sport_id=$1
          AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at)
              >= ($2::date::timestamp AT TIME ZONE 'UTC')
          AND COALESCE((e.provider_payload->'regularV1'->>'scheduled')::timestamptz,e.scheduled_at)
              < (($2::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC')
          AND p.provider_market_key LIKE 'regular-v1:%'
          AND NOT (e.provider_event_id = ANY($3::text[]))
      `, [scope.sportId,scope.date,scope.ids]);
    }

    const promoter = await client.query(
      "SELECT to_regprocedure('public.activate_observed_regular_v1_ht_mappings()') IS NOT NULL AS available"
    );
    if (promoter.rows?.[0]?.available === true) {
      await client.query("SELECT public.activate_observed_regular_v1_ht_mappings()");
    }
  });

  return { events:eventCount,markets:marketCount,prices:priceCount };
}

export async function persistRegularV1PartialSnapshot(events,snapshotAt=new Date().toISOString(),{transaction=tx}={}) {
  return persistRegularV1Snapshot(events,snapshotAt,{
    complete:false,scopes:[],allowPartial:true,transaction
  });
}
