const VALID_PERIODS=new Set(["FT","HT"]);

export function buildMarketCleanupPlan(marketTasks=[]){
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
  const eventIds=[...new Set(expectedMarkets.map(item=>item.provider_event_id))].sort();
  return {eventIds,expectedMarkets};
}
