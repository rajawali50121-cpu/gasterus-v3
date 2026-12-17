import { query } from "../db.js";

const MARKET_DEFINITIONS = Object.freeze({
  "102": { marketCode: "SOCCER_1X2_3WAY", periodCode: "HT", selections: ["HOME", "DRAW", "AWAY"] }
});

function parseNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function parseSpecifiers(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return {};
  const raw = value.trim();
  if (raw.startsWith("{")) {
    try { const parsed = JSON.parse(raw); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; }
    catch { return {}; }
  }
  const result = {};
  for (const part of raw.split(/[|&,;]/)) {
    const separator = part.indexOf("=");
    if (separator > 0) result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return result;
}
function selectionCode(marketCode, rawType) {
  const type = String(rawType || "").trim().toLowerCase();
  if (marketCode !== "SOCCER_1X2_3WAY") return null;
  return ({ home: "HOME", draw: "DRAW", away: "AWAY" })[type] || null;
}
function median(values) {
  const sorted = [...values].sort((a,b)=>a-b);
  const middle = Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2;
}
function fairBookProbabilities(book, expected) {
  const odds=expected.map(code=>book.get(code));
  if(odds.some(value=>!Number.isFinite(value)||value<=1))return null;
  const implied=odds.map(value=>1/value),total=implied.reduce((a,b)=>a+b,0);
  if(!Number.isFinite(total)||total<=0)return null;
  return Object.fromEntries(expected.map((code,i)=>[code,implied[i]/total]));
}
function marketIdentity(row) {
  const id=String(row.provider_market_id||"");
  const key=String(row.provider_market_key||"");
  const regularV1=key.startsWith("regular-v1:")||row.provider_product==="oddscomparison-regular-v1";
  if(!regularV1||id!=="102")return null;
  return {...MARKET_DEFINITIONS["102"],source:"ODDS_COMPARISON_REGULAR_V1"};
}
export function buildBaselineMarkets(rows,{now=Date.now(),regularMaxAgeMs=78*60*60*1000}={}) {
  if(!Array.isArray(rows)||!Number.isFinite(now)||!Number.isSafeInteger(regularMaxAgeMs)||regularMaxAgeMs<1)
    throw new TypeError("ODDS_COMPARISON_BASELINE_INPUT_INVALID");
  const groups=new Map();
  for(const row of rows){
    const identity=marketIdentity(row);if(!identity)continue;
    const timestamp=Date.parse(String(row.source_updated_at||""));
    if(!Number.isFinite(timestamp)||timestamp>now+60_000||now-timestamp>regularMaxAgeMs)continue;
    const code=selectionCode(identity.marketCode,row.outcome_type);if(!code)continue;
    const odds=parseNumber(row.odds_decimal);if(!Number.isFinite(odds)||odds<=1||odds>1000)continue;
    const key=[row.provider_event_id,identity.marketCode,identity.periodCode].join("|");
    let group=groups.get(key);
    if(!group){group={providerEventId:row.provider_event_id,marketCode:identity.marketCode,periodCode:identity.periodCode,
      source:identity.source,books:new Map(),providerMarketKeys:new Set(),sourceUpdatedAt:timestamp};groups.set(key,group);}
    group.sourceUpdatedAt=Math.max(group.sourceUpdatedAt,timestamp);
    group.providerMarketKeys.add(String(row.provider_market_key));
    const bookId=String(row.provider_book_id||"");if(!bookId)continue;
    if(!group.books.has(bookId))group.books.set(bookId,new Map());
    const book=group.books.get(bookId);if(!book.has(code))book.set(code,odds);
  }
  const result=new Map();
  for(const group of groups.values()){
    const expected=MARKET_DEFINITIONS["102"].selections;
    const completeBooks=[...group.books.values()].map(book=>fairBookProbabilities(book,expected)).filter(Boolean);
    if(!completeBooks.length)continue;
    const medians=Object.fromEntries(expected.map(code=>[code,median(completeBooks.map(book=>book[code]))]));
    const total=Object.values(medians).reduce((a,b)=>a+b,0);if(!Number.isFinite(total)||total<=0)continue;
    const baseline={providerEventId:group.providerEventId,marketCode:group.marketCode,periodCode:group.periodCode,
      lineValue:null,source:group.source,sourceUpdatedAt:new Date(group.sourceUpdatedAt).toISOString(),
      validUntil:new Date(group.sourceUpdatedAt+regularMaxAgeMs).toISOString(),
      providerMarketKeys:[...group.providerMarketKeys].sort(),bookCount:completeBooks.length,
      selections:expected.map(code=>({selectionCode:code,fairProbability:medians[code]/total}))};
    if(!result.has(group.providerEventId))result.set(group.providerEventId,[]);
    result.get(group.providerEventId).push(baseline);
  }
  return result;
}
export function blendBaselineProbabilities({baselineSelections,modelSelections=[],modelBlendBps=0}) {
  if(!Array.isArray(baselineSelections)||!Number.isSafeInteger(modelBlendBps)||modelBlendBps<0||modelBlendBps>5000)
    throw new TypeError("ODDS_COMPARISON_BLEND_INPUT_INVALID");
  const baseline=new Map(baselineSelections.map(item=>[String(item.selectionCode||item.key||"").toUpperCase(),Number(item.fairProbability)]));
  if(!baseline.size||[...baseline.values()].some(v=>!Number.isFinite(v)||v<=0||v>=1))throw new Error("ODDS_COMPARISON_BASELINE_INVALID");
  const model=new Map((Array.isArray(modelSelections)?modelSelections:[]).map(item=>[String(item.selectionCode||item.key||"").toUpperCase(),Number(item.fairProbability)]));
  const weight=modelBlendBps/10_000;
  const blended=[...baseline.entries()].map(([code,p])=>{
    const modelP=model.get(code);
    if(weight>0&&(!Number.isFinite(modelP)||modelP<=0||modelP>=1))throw new Error("ODDS_COMPARISON_MODEL_BLEND_UNAVAILABLE");
    return {selectionCode:code,fairProbability:weight===0?p:p*(1-weight)+modelP*weight};
  });
  const total=blended.reduce((a,b)=>a+b.fairProbability,0);
  if(!Number.isFinite(total)||total<=0)throw new Error("ODDS_COMPARISON_BLEND_INVALID");
  return blended.map(item=>({...item,fairProbability:item.fairProbability/total}));
}
export async function loadRegularV1Baseline(eventIds,options={}) {
  const ids=[...new Set((Array.isArray(eventIds)?eventIds:[]).filter(v=>typeof v==="string"&&/^sr:sport_event:\d+$/.test(v)))];
  if(!ids.length)return new Map();
  const regularMaxAgeMs=options.regularMaxAgeMs??78*60*60*1000;
  const result=await query(
    "SELECT m.provider_event_id,m.provider_market_id,m.provider_market_key, "+
    "m.provider_payload->>'specifiers' AS specifiers,m.provider_payload->>'providerProduct' AS provider_product, "+
    "p.provider_book_id,p.outcome_type,p.odds_decimal::text AS odds_decimal,p.line_value,p.source_updated_at "+
    "FROM sportsbook_v2_markets m JOIN sportsbook_v2_prices p "+
    "ON p.provider_event_id=m.provider_event_id AND p.provider_market_key=m.provider_market_key "+
    "WHERE m.provider_event_id=ANY($1::text[]) AND m.provider_market_id=ANY($3::text[]) "+
    "AND m.is_active=TRUE AND m.is_live=FALSE AND p.is_active=TRUE "+
    "AND p.source_updated_at>=now()-($2::bigint*interval '1 millisecond') "+
    "AND p.source_updated_at<=now()+interval '60 seconds' ORDER BY p.source_updated_at DESC",
    [ids,regularMaxAgeMs,["102"]]
  );
  return buildBaselineMarkets(result.rows||[],{...options,regularMaxAgeMs});
}
