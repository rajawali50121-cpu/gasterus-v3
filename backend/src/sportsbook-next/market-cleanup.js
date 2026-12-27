const VALID_PERIODS=new Set(["FT","HT"]);

export function buildMarketCleanupPlan(marketTasks=[],eventIds=[]){
  const expected=new Map();
  for(const task of marketTasks||[]){
    const eventId=String(task?.eventId??"").trim();
    const market=task?.market||{};
    const marketCode=String(market.marketCode??"").trim();
    const periodCode=String(market.periodCode??"").trim().toUpperCase();
    const rawLineValue=market.lineValue;
    const lineValue=rawLineValue==null?null:Number(rawLineValue);
    if(!eventId||!marketCode||!VALID_PERIODS.has(periodCode)||
       (rawLineValue!=null&&!Number.isFinite(lineValue))){
      throw Object.assign(new Error("Invalid internal market cleanup identity"),{
        code:"INVALID_MARKET_CLEANUP_IDENTITY"
      });
    }
    const identity={
      provider_event_id:eventId,
      market_code:marketCode,
      period_code:periodCode,
      line_value:lineValue
    };
    const key=[eventId,marketCode,periodCode,lineValue==null?"NULL":String(lineValue)].join("|");
    expected.set(key,identity);
  }
  const expectedMarkets=[...expected.values()].sort((a,b)=>
    a.provider_event_id.localeCompare(b.provider_event_id)||
    a.market_code.localeCompare(b.market_code)||
    a.period_code.localeCompare(b.period_code)||
    (a.line_value??-999999)-(b.line_value??-999999)
  );
  const affectedEventIds=[...new Set([
    ...expectedMarkets.map(item=>item.provider_event_id),
    ...(Array.isArray(eventIds)?eventIds:[]).map(value=>String(value??"").trim()).filter(Boolean)
  ])].sort();
  return {eventIds:affectedEventIds,expectedMarkets};
}

const SUSPEND_STALE_MARKETS_SQL=`
  WITH expected_markets AS (
    SELECT provider_event_id,market_code,period_code,line_value
    FROM jsonb_to_recordset($2::jsonb) AS expected(
      provider_event_id text,market_code text,period_code text,line_value numeric
    )
  ),
  suspended_markets AS (
    UPDATE sportsbook_internal_markets m
    SET status='SUSPENDED',version=version+1,updated_at=now()
    WHERE m.provider_event_id=ANY($1::text[])
      AND m.odds_origin='MODEL'
      AND m.status='ACTIVE'
      AND NOT EXISTS (
        SELECT 1 FROM expected_markets expected
        WHERE expected.provider_event_id=m.provider_event_id
          AND expected.market_code=m.market_code
          AND expected.period_code=m.period_code
          AND expected.line_value IS NOT DISTINCT FROM m.line_value
      )
    RETURNING id
  ),
  closed_selections AS (
    UPDATE sportsbook_internal_selections s
    SET status='CLOSED',version=version+1,updated_at=now()
    WHERE s.status='ACTIVE'
      AND (
        s.market_id IN (SELECT id FROM suspended_markets)
        OR s.market_id IN (
          SELECT id FROM sportsbook_internal_markets
          WHERE odds_origin='MODEL' AND status='SUSPENDED'
        )
      )
    RETURNING id
  )
  SELECT
    (SELECT COUNT(*) FROM suspended_markets)::int AS suspended_markets,
    (SELECT COUNT(*) FROM closed_selections)::int AS suspended_selections
`;


const SUSPEND_UNSAFE_MODEL_MARKETS_SQL=`
  WITH suspended_markets AS (
    UPDATE sportsbook_internal_markets m
    SET status='SUSPENDED',version=version+1,updated_at=now()
    WHERE m.odds_origin='MODEL'
      AND m.status='ACTIVE'
      AND (
        m.odds_expires_at IS NULL
        OR m.odds_expires_at <= now()
        OR NOT EXISTS (
          SELECT 1
          FROM sportsbook_v2_events e
          WHERE e.provider_event_id=m.provider_event_id
            AND lower(e.event_status) IN ('not_started','scheduled')
            AND e.provider_generated_at IS NOT NULL
            AND e.provider_generated_at > now()-interval '900 seconds'
            AND e.provider_generated_at <= now()+interval '60 seconds'
            AND e.snapshot_at IS NOT NULL
            AND e.snapshot_at > now()-interval '900 seconds'
            AND e.snapshot_at <= now()+interval '60 seconds'
        )
      )
    RETURNING id
  ),
  closed_selections AS (
    UPDATE sportsbook_internal_selections s
    SET status='CLOSED',version=version+1,updated_at=now()
    WHERE s.status='ACTIVE'
      AND (
        s.market_id IN (SELECT id FROM suspended_markets)
        OR s.market_id IN (
          SELECT id FROM sportsbook_internal_markets
          WHERE odds_origin='MODEL' AND status='SUSPENDED'
        )
      )
    RETURNING id
  )
  SELECT
    (SELECT COUNT(*) FROM suspended_markets)::int AS suspended_markets,
    (SELECT COUNT(*) FROM closed_selections)::int AS suspended_selections
`;

// Global fail-closed sweep: it deliberately does not depend on a fresh fixture
// batch, so expired/stale markets are suspended even when the feed is empty.
export async function suspendExpiredOrStaleModelMarkets(query){
  if(typeof query!=="function")throw new TypeError("query must be a function");
  const result=await query(SUSPEND_UNSAFE_MODEL_MARKETS_SQL);
  return {
    suspendedMarkets:Number(result.rows?.[0]?.suspended_markets||0),
    suspendedSelections:Number(result.rows?.[0]?.suspended_selections||0)
  };
}

export async function suspendStaleModelMarkets(query,marketTasks=[],eventIds=[]){
  if(typeof query!=="function")throw new TypeError("query must be a function");
  const plan=buildMarketCleanupPlan(marketTasks,eventIds);
  if(!plan.eventIds.length)return {
    expectedMainMarkets:0,suspendedMarkets:0,suspendedSelections:0
  };
  const result=await query(SUSPEND_STALE_MARKETS_SQL,[
    plan.eventIds,JSON.stringify(plan.expectedMarkets)
  ]);
  return {
    expectedMainMarkets:plan.expectedMarkets.length,
    suspendedMarkets:Number(result.rows?.[0]?.suspended_markets||0),
    suspendedSelections:Number(result.rows?.[0]?.suspended_selections||0)
  };
}
