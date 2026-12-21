import { query } from "../db.js";

// 72-hour approved Regular v1 polling cadence plus a 6-hour recovery grace.
// This is reference-feed retention; member-facing odds expiry remains separately capped at 30–900 seconds.
const REGULAR_V1_BASELINE_MAX_AGE_MS = 78 * 60 * 60 * 1000;

const MARKET_DEFINITIONS = Object.freeze({
  "2": { marketName:"3way", marketCode:"SOCCER_1X2_3WAY", periodCode:"FT", selections:["HOME","DRAW","AWAY"], lineRequired:false },
  "102": { marketName:"1x2_half_time", marketCode:"SOCCER_1X2_3WAY", periodCode:"HT", selections:["HOME","DRAW","AWAY"], lineRequired:false },
  "3": { marketName:"total", marketCode:"SOCCER_TOTALS_2WAY", periodCode:"FT", selections:["OVER","UNDER"], lineRequired:true },
  "5": { marketName:"asian_handicap", marketCode:"SOCCER_ASIAN_HANDICAP_2WAY", periodCode:"FT", selections:["HOME_HANDICAP","AWAY_HANDICAP"], lineRequired:true }
});

function parseNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function selectionCode(marketCode, rawType) {
  const type=String(rawType||"").trim().toLowerCase();
  if(marketCode==="SOCCER_1X2_3WAY")return ({home:"HOME",draw:"DRAW",away:"AWAY"})[type]||null;
  if(marketCode==="SOCCER_TOTALS_2WAY")return ({over:"OVER",under:"UNDER"})[type]||null;
  if(marketCode==="SOCCER_ASIAN_HANDICAP_2WAY")return ({home:"HOME_HANDICAP",away:"AWAY_HANDICAP"})[type]||null;
  return null;
}
function median(values) {
  const sorted=[...values].sort((a,b)=>a-b);
  const middle=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;
}
function fairBookProbabilities(book,expected) {
  const odds=expected.map(code=>book.get(code));
  if(odds.some(value=>!Number.isFinite(value)||value<=1))return null;
  const implied=odds.map(value=>1/value),total=implied.reduce((a,b)=>a+b,0);
  if(!Number.isFinite(total)||total<=0)return null;
  return Object.fromEntries(expected.map((code,i)=>[code,implied[i]/total]));
}
function marketIdentity(row) {
  const id=String(row.provider_market_id||"");
  const definition=MARKET_DEFINITIONS[id];
  const key=String(row.provider_market_key||"");
  const regularV1=key.startsWith("regular-v1:")||row.provider_product==="oddscomparison-regular-v1";
  if(!regularV1||!definition||String(row.market_name||"")!==definition.marketName)return null;
  if(id==="2"&&(key!=="regular-v1:2|3way"||
     String(row.specifiers??"").trim()!==""||parseNumber(row.market_line_value)!==null))return null;
  if(id==="102"&&(key!=="regular-v1:102|1x2_half_time"||
     String(row.specifiers??"").trim()!==""||parseNumber(row.market_line_value)!==null))return null;
  if(id==="3"||id==="5"){
    const specifierName=id==="3"?"total":"handicap";
    const prefix=`regular-v1:${id}|${definition.marketName}|${specifierName}=`;
    if(!key.startsWith(prefix))return null;
    const keyLine=key.slice(prefix.length);
    if(!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(keyLine))return null;
    if(String(row.specifiers??"").trim()!==`${specifierName}=${keyLine}`)return null;
    const payloadLine=parseNumber(row.market_line_value);
    if(!Number.isFinite(payloadLine)||Math.abs(payloadLine-Number(keyLine))>1e-8)return null;
  }
  return {...definition,source:"ODDS_COMPARISON_REGULAR_V1"};
}
export function buildBaselineMarkets(rows,{now=Date.now(),regularMaxAgeMs=REGULAR_V1_BASELINE_MAX_AGE_MS}={}) {
  if(!Array.isArray(rows)||!Number.isFinite(now)||!Number.isSafeInteger(regularMaxAgeMs)||regularMaxAgeMs<1)
    throw new TypeError("ODDS_COMPARISON_BASELINE_INPUT_INVALID");
  const groups=new Map();
  for(const row of rows){
    const identity=marketIdentity(row);if(!identity)continue;
    const timestamp=Date.parse(String(row.source_updated_at||""));
    if(!Number.isFinite(timestamp)||timestamp>now+60_000||now-timestamp>regularMaxAgeMs)continue;
    const code=selectionCode(identity.marketCode,row.outcome_type);if(!code)continue;
    const lineValue=identity.lineRequired?parseNumber(row.market_line_value):null;
    if(identity.lineRequired&&(!Number.isFinite(lineValue)||Math.abs(lineValue)>4||
       Math.abs(lineValue*4-Math.round(lineValue*4))>1e-8))continue;
    const odds=parseNumber(row.odds_decimal);if(!Number.isFinite(odds)||odds<=1||odds>1000)continue;
    const key=[row.provider_event_id,identity.marketCode,identity.periodCode,
      lineValue===null?"":String(Number(lineValue.toFixed(4)))].join("|");
    let group=groups.get(key);
    if(!group){
      group={providerEventId:row.provider_event_id,marketCode:identity.marketCode,
        periodCode:identity.periodCode,lineValue,source:identity.source,books:new Map(),
        providerMarketKeys:new Set(),sourceUpdatedAt:timestamp};
      groups.set(key,group);
    }
    group.sourceUpdatedAt=Math.max(group.sourceUpdatedAt,timestamp);
    group.providerMarketKeys.add(String(row.provider_market_key));
    const bookId=String(row.provider_book_id||"");if(!bookId)continue;
    if(!group.books.has(bookId))group.books.set(bookId,new Map());
    const book=group.books.get(bookId);
    if(!book.has(code))book.set(code,odds);
  }
  const result=new Map();
  for(const group of groups.values()){
    const expected=MARKET_DEFINITIONS[
      group.marketCode==="SOCCER_1X2_3WAY"?(group.periodCode==="HT"?"102":"2"):
      group.marketCode==="SOCCER_TOTALS_2WAY"?"3":"5"
    ].selections;
    const completeBooks=[...group.books.values()].map(book=>fairBookProbabilities(book,expected)).filter(Boolean);
    if(!completeBooks.length)continue;
    const medians=Object.fromEntries(expected.map(code=>[code,median(completeBooks.map(book=>book[code]))]));
    const total=Object.values(medians).reduce((a,b)=>a+b,0);if(!Number.isFinite(total)||total<=0)continue;
    const baseline={
      providerEventId:group.providerEventId,marketCode:group.marketCode,periodCode:group.periodCode,
      lineValue:group.lineValue,source:group.source,
      sourceUpdatedAt:new Date(group.sourceUpdatedAt).toISOString(),
      validUntil:new Date(group.sourceUpdatedAt+regularMaxAgeMs).toISOString(),
      providerMarketKeys:[...group.providerMarketKeys].sort(),bookCount:completeBooks.length,
      selections:expected.map(code=>({selectionCode:code,fairProbability:medians[code]/total}))
    };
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
  const regularMaxAgeMs=options.regularMaxAgeMs??REGULAR_V1_BASELINE_MAX_AGE_MS;
  const result=await query(
    "SELECT m.provider_event_id,m.provider_market_id,m.provider_market_key,m.market_name, "+
    "m.provider_payload->>'lineValue' AS market_line_value, "+
    "m.provider_payload->>'specifiers' AS specifiers,m.provider_payload->>'providerProduct' AS provider_product, "+
    "p.provider_book_id,p.outcome_type,p.odds_decimal::text AS odds_decimal,p.line_value,p.source_updated_at "+
    "FROM sportsbook_v2_markets m JOIN sportsbook_v2_prices p "+
    "ON p.provider_event_id=m.provider_event_id AND p.provider_market_key=m.provider_market_key "+
    "WHERE m.provider_event_id=ANY($1::text[]) AND m.provider_market_id=ANY($3::text[]) "+
    "AND m.is_active=TRUE AND m.is_live=FALSE AND p.is_active=TRUE "+
    "AND p.source_updated_at>=now()-($2::bigint*interval '1 millisecond') "+
    "AND p.source_updated_at<=now()+interval '60 seconds' ORDER BY p.source_updated_at DESC",
    [ids,regularMaxAgeMs,["2","3","5","102"]]
  );
  return buildBaselineMarkets(result.rows||[],{...options,regularMaxAgeMs});
}
