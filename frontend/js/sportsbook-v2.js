import { api } from "./api.js";
import { decimalOddsToMicros } from "./sportsbook-odds.js";

const root=document.querySelector("#events");
const SPORTSBOOK_API_BASE=String(window.GASTERUS_API_BASE||"/api").replace(/\/+$/,"");
const statusEl=document.querySelector("#feed-status");
const realtimeStatusEl=document.querySelector("#realtime-status");
const dateFilterInput=document.querySelector("#event-date-filter");
const notice=document.querySelector("#notice");
const countEl=document.querySelector("#event-count");
const updatedEl=document.querySelector("#updated-at");
const refreshButton=document.querySelector("#refresh");
const slipCountEl=document.querySelector("#betslip-count");
const mobileSlipCountEl=document.querySelector("#mobile-slip-count");
const searchInput=document.querySelector("#event-search");
const marketFilterSelect=document.querySelector("#market-filter");
const periodFilterSelect=document.querySelector("#period-filter");
const oddsFormatSelect=document.querySelector("#odds-format");
let allEvents=[];
let activeTab="early";
let oddsFormat="decimal";
let sportsbookSocket=null;
let realtimeSequence=0;
let reconnectAttempts=0;
let reconnectTimer=null;
let realtimeConnected=false;

const betslip=document.querySelector("#betslip");
const betslipSelections=document.querySelector("#betslip-selections");
const betslipSummary=document.querySelector("#betslip-summary");
const totalOddsEl=document.querySelector("#slip-total-odds");
const payoutEl=document.querySelector("#slip-total-payout");
const stakeInput=document.querySelector("#bet-stake");
const betLimitsNote=document.querySelector("#bet-limits-note");
const submitBet=document.querySelector("#submit-bet");
const betslipStatus=document.querySelector("#betslip-status");
const ticketHistory=document.querySelector("#ticket-history");
const refreshTickets=document.querySelector("#refresh-tickets");
const selectedLegs=new Map();
const detailDialog=document.querySelector("#match-detail-dialog");
const detailTitle=document.querySelector("#match-detail-title");
const detailContent=document.querySelector("#match-detail-content");
const pendingTicketKeys=new Map();
const PENDING_TICKET_KEYS_STORAGE="gasterus_sportsbook_pending_ticket_keys_v1";
const LAST_TICKET_CONFIRMATION_STORAGE="gasterus_sportsbook_last_ticket_confirmation_v1";
let betAcceptanceEnabled=false;
let betAcceptanceReasons=[];
let bettingLimits={single:null,parlay:null};
function getCurrentBetLimits(){
  const type=selectedLegs.size>1?"parlay":"single";
  return {...(bettingLimits[type]||{}),type};
}
function isValidLimitSet(value){
  return Boolean(value&&Number.isSafeInteger(value.minStakeIdr)&&value.minStakeIdr>0&&
    Number.isSafeInteger(value.maxStakeIdr)&&value.maxStakeIdr>=value.minStakeIdr&&
    Number.isSafeInteger(value.maxPayoutIdr)&&value.maxPayoutIdr>=value.minStakeIdr);
}
function updateStakeInputLimits(){
  const limits=getCurrentBetLimits();
  const label=limits.type==="parlay"?"Mix parlay":"Tunggal";
  if(!isValidLimitSet(limits)){
    stakeInput.removeAttribute("min");
    stakeInput.removeAttribute("max");
    if(betLimitsNote)betLimitsNote.textContent=label+": batas taruhan belum tersedia dari konfigurasi server.";
    return;
  }
  stakeInput.min=String(limits.minStakeIdr);
  stakeInput.max=String(limits.maxStakeIdr);
  if(betLimitsNote){
    betLimitsNote.textContent=label+": min "+money(limits.minStakeIdr)+" · maks stake "+
      money(limits.maxStakeIdr)+" · maks payout "+money(limits.maxPayoutIdr);
  }
}
function normalizeLimitSet(value){
  if(!value||typeof value!=="object")return null;
  const parsed={
    minStakeIdr:Number(value.minStakeIdr),
    maxStakeIdr:Number(value.maxStakeIdr),
    maxPayoutIdr:Number(value.maxPayoutIdr)
  };
  return isValidLimitSet(parsed)?parsed:null;
}

function getPendingTicketKey(fingerprint){
  if(pendingTicketKeys.has(fingerprint))return pendingTicketKeys.get(fingerprint);
  try{
    const stored=JSON.parse(sessionStorage.getItem(PENDING_TICKET_KEYS_STORAGE)||"{}");
    if(stored&&typeof stored==="object"&&typeof stored[fingerprint]==="string"){
      pendingTicketKeys.set(fingerprint,stored[fingerprint]);
      return stored[fingerprint];
    }
  }catch{}
  const key=crypto.randomUUID();
  pendingTicketKeys.set(fingerprint,key);
  try{
    const stored=JSON.parse(sessionStorage.getItem(PENDING_TICKET_KEYS_STORAGE)||"{}");
    const entries=stored&&typeof stored==="object"?stored:{};
    entries[fingerprint]=key;
    const keys=Object.keys(entries);
    for(const oldKey of keys.slice(0,Math.max(0,keys.length-10)))delete entries[oldKey];
    sessionStorage.setItem(PENDING_TICKET_KEYS_STORAGE,JSON.stringify(entries));
  }catch{}
  return key;
}

function saveTicketConfirmation(ticket){
  const confirmation={
    invoice:String(ticket?.invoice||""),
    status:String(ticket?.status||"DITERIMA"),
    balanceAfter:Number.isFinite(Number(ticket?.balanceAfter))?Number(ticket.balanceAfter):null,
    savedAt:Date.now()
  };
  try{sessionStorage.setItem(LAST_TICKET_CONFIRMATION_STORAGE,JSON.stringify(confirmation));}catch{}
  return confirmation;
}
function restoreTicketConfirmation(){
  try{
    const raw=sessionStorage.getItem(LAST_TICKET_CONFIRMATION_STORAGE);
    if(!raw)return false;
    sessionStorage.removeItem(LAST_TICKET_CONFIRMATION_STORAGE);
    const confirmation=JSON.parse(raw);
    if(!confirmation||typeof confirmation.invoice!=="string"||!confirmation.invoice||
      !Number.isFinite(confirmation.savedAt)||Date.now()-confirmation.savedAt>15*60*1000)return false;
    const balance=Number.isFinite(confirmation.balanceAfter)
      ?` Saldo setelah transaksi: ${money(confirmation.balanceAfter)}.`:"";
    betslipStatus.textContent=`Tiket ${confirmation.invoice} diterima. Status: ${confirmation.status}.${balance}`;
    return true;
  }catch{return false;}
}

function clearPendingTicketKey(fingerprint){
  pendingTicketKeys.delete(fingerprint);
  try{
    const stored=JSON.parse(sessionStorage.getItem(PENDING_TICKET_KEYS_STORAGE)||"{}");
    if(stored&&typeof stored==="object"){
      delete stored[fingerprint];
      sessionStorage.setItem(PENDING_TICKET_KEYS_STORAGE,JSON.stringify(stored));
    }
  }catch{}
}

function setStatus(state,label){statusEl.dataset.state=state;statusEl.querySelector("span").textContent=label;}
function setRealtimeStatus(state,label,detail){
  if(!realtimeStatusEl)return;
  realtimeStatusEl.className="realtime-status is-"+state;
  realtimeStatusEl.querySelector("strong").textContent=label;
  realtimeStatusEl.querySelector("small").textContent=detail||"";
}
function selectedLegsNeedReview(){return [...selectedLegs.values()].some(leg=>leg.priceChanged||leg.priceSuspended);}
function updateSelectedLegPrices(events){
  const eventById=new Map(events.map(event=>[event.id,event]));
  for(const leg of selectedLegs.values()){
    const event=eventById.get(leg.sportEventId);
    const market=event?.markets?.find(item=>item.internalMarketId===leg.internalMarketId);
    const outcome=market?.books?.flatMap(book=>book.outcomes||[]).find(item=>item.internalSelectionId===leg.internalSelectionId);
    const expiresAt=market?.oddsExpiresAt?Date.parse(market.oddsExpiresAt):NaN;
    const active=Boolean(event&&market&&outcome&&event.betstopActive!==true&&market.isActive!==false&&
      outcome.bettable===true&&(!Number.isFinite(expiresAt)||expiresAt>Date.now()));
    leg.priceSuspended=!active;
    if(outcome&&isValidOdds(outcome.oddsDecimal)){
      const currentOdds=String(outcome.oddsDecimal);
      if(currentOdds===leg.expectedOdds){
        leg.priceChanged=false;
        leg.pendingOdds=null;
      }else{
        leg.priceChanged=true;
        leg.pendingOdds=currentOdds;
      }
    }else if(active&&!leg.priceChanged){
      leg.pendingOdds=null;
    }
  }
}
function acceptSelectedLegPrice(eventId){
  const leg=selectedLegs.get(eventId);
  if(!leg||leg.priceSuspended||!leg.pendingOdds)return;
  leg.expectedOdds=leg.pendingOdds;
  leg.pendingOdds=null;
  leg.priceChanged=false;
  renderBetslip();
  syncSelectionButtons();
}
function el(tag,className,text){const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=String(text);return node;}
function money(value){return new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0}).format(value);}
function isValidOdds(value){return typeof value==="number"&&Number.isFinite(value)&&value>1.00;}
function oddsChangeKey(event,market,book,outcome){
  if(!event?.id||!market?.key||!book?.id||!outcome?.selectionKey)return null;
  return `${event.id}:${market.key}:${book.id}:${outcome.selectionKey}`;
}
function createOddsSnapshotTracker(){
  let previousOddsMap=new Map();
  let hasBaseline=false;
  const changes=new Map();
  return {
    accept(events,now=Date.now()){
      const nextOddsMap=new Map();
      for(const event of Array.isArray(events)?events:[]){
        for(const market of Array.isArray(event?.markets)?event.markets:[]){
          for(const book of Array.isArray(market?.books)?market.books:[]){
            for(const outcome of Array.isArray(book?.outcomes)?book.outcomes:[]){
              if(!isValidOdds(outcome?.oddsDecimal))continue;
              const key=oddsChangeKey(event,market,book,outcome);
              if(!key)continue;
              const nextPrice=outcome.oddsDecimal;
              const previousPrice=previousOddsMap.get(key);
              if(hasBaseline&&previousPrice!==undefined&&previousPrice.toFixed(2)!==nextPrice.toFixed(2))
                changes.set(key,{
                  direction:nextPrice>previousPrice?"up":"down",
                  previousPrice,currentPrice:nextPrice,expiresAt:now+12000
                });
              nextOddsMap.set(key,nextPrice);
            }
          }
        }
      }
      previousOddsMap=nextOddsMap;
      hasBaseline=true;
      for(const [key,change] of changes)if(change.expiresAt<=now)changes.delete(key);
    },
    get(event,market,book,outcome,now=Date.now()){
      const key=oddsChangeKey(event,market,book,outcome);
      if(!key)return null;
      const change=changes.get(key);
      if(!change||change.expiresAt<=now){if(change)changes.delete(key);return null;}
      return change;
    }
  };
}
const oddsSnapshotTracker=createOddsSnapshotTracker();
function oddsChangeIndicator(event,market,book,outcome){
  const change=oddsSnapshotTracker.get(event,market,book,outcome);
  if(!change)return null;
  const direction=change.direction;
  const indicator=el("span",`odds-change-indicator is-${direction}`,direction==="up"?"▲":"▼");
  indicator.append(el("small","odds-change-previous",
    `${change.previousPrice.toFixed(2)} → ${change.currentPrice.toFixed(2)}`));
  indicator.title=`Odds ${direction==="up"?"naik":"turun"} dari ${change.previousPrice.toFixed(2)} ke ${change.currentPrice.toFixed(2)}`;
  indicator.setAttribute("aria-label",indicator.title);
  return indicator;
}
function expectedOutcomeCount(market){
  const code=String(market?.marketCode||"");
  if(code==="SOCCER_1X2_3WAY")return 3;
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY"||code==="SOCCER_TOTALS_2WAY")return 2;
  return 0;
}
function completeOutcomeSet(book,market,requireBettable=false){
  const outcomes=(Array.isArray(book?.outcomes)?book.outcomes:[]).filter(outcome=>
    isValidOdds(outcome?.oddsDecimal)&&(!requireBettable||outcome?.bettable===true));
  const code=String(market?.marketCode||"");
  if(code==="SOCCER_1X2_3WAY"){
    const types=new Set(outcomes.map(outcome=>String(outcome?.type||"").toLowerCase()));
    return ["home","draw","away"].every(type=>types.has(type));
  }
  const kind=code==="SOCCER_ASIAN_HANDICAP_2WAY"?"handicap":
    code==="SOCCER_TOTALS_2WAY"?"totals":null;
  if(!kind)return false;
  const groups=new Map();
  for(const outcome of outcomes){
    const type=String(outcome?.type||"").toLowerCase();
    const side=kind==="totals"
      ?(type==="over"?"over":type==="under"?"under":null)
      :(["home","home_handicap","1"].includes(type)?"home":
        ["away","away_handicap","2"].includes(type)?"away":null);
    if(!side||outcome?.line==null||outcome.line==="")continue;
    const line=Number(outcome.line);
    if(!Number.isFinite(line))continue;
    const key=(kind==="handicap"?Math.abs(line):line).toFixed(3);
    if(!groups.has(key))groups.set(key,new Set());
    groups.get(key).add(side);
  }
  return [...groups.values()].some(sides=>
    kind==="totals"?sides.has("over")&&sides.has("under"):sides.has("home")&&sides.has("away"));
}
function hasCompleteOutcomes(book,market){
  return completeOutcomeSet(book,market,false);
}
function hasBettableCompleteOutcomes(book,market){
  return completeOutcomeSet(book,market,true);
}
function selectPrimaryBook(market){
  const priceSources=Array.isArray(market?.books)?market.books:[];
  return priceSources.find(source=>hasBettableCompleteOutcomes(source,market))||
    priceSources.find(source=>hasCompleteOutcomes(source,market))||null;
}
function marketPeriod(market){
  const period=String(market?.periodCode||"").toUpperCase();
  return period==="FT"||period==="HT"?period:null;
}
function groupEventsByCompetition(events){
  const groups=new Map();
  for(const event of events){
    const competition=String(event?.competition||"").trim()||"Kompetisi belum tersedia";
    const identity=String(event?.competitionId||competition.toLocaleLowerCase("id-ID"));
    if(!groups.has(identity))groups.set(identity,{competition,events:[]});
    const group=groups.get(identity);
    if(group.competition==="Kompetisi belum tersedia"&&competition!=="Kompetisi belum tersedia")group.competition=competition;
    group.events.push(event);
  }
  const popular=["premier league","uefa champions league","champions league","la liga","serie a","bundesliga","ligue 1","liga 1"];
  return [...groups.values()].sort((a,b)=>{
    const rank=name=>{const value=name.toLowerCase();const index=popular.findIndex(item=>value.includes(item));return index<0?popular.length:index;};
    return rank(a.competition)-rank(b.competition)||a.competition.localeCompare(b.competition,"id");
  });
}
function compactOutcomeLabel(market,outcome){
  const code=String(market?.marketCode||"");
  const type=String(outcome?.type||"").toLowerCase();
  if(code==="SOCCER_1X2_3WAY")return ({home:"1",draw:"X",away:"2"})[type]||"—";
  if(code==="SOCCER_TOTALS_2WAY")return type==="over"?"O":type==="under"?"U":"—";
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY")
    return type==="home"||type==="home_handicap"?"H":type==="away"||type==="away_handicap"?"A":"—";
  return String(outcome?.type||"Odds").toUpperCase().slice(0,3);
}
function marketDisplayName(market){
  const code=String(market?.marketCode||"");
  const period=marketPeriod(market)||"FT";
  if(code==="SOCCER_1X2_3WAY")return `${period} 1X2`;
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY")return `${period} ASIAN HANDICAP`;
  if(code==="SOCCER_TOTALS_2WAY")return `${period} OVER / UNDER`;
  return String(market?.name||code||"Market");
}
function outcomeDisplayName(outcome,event){
  const type=String(outcome?.type||"").toLowerCase();
  const labels={home:event?.home||"Home",draw:"Draw",away:event?.away||"Away",home_handicap:event?.home||"Home",away_handicap:event?.away||"Away",over:"Over",under:"Under",odd:"Odd",even:"Even"};
  return labels[type]||outcome?.name||outcome?.type||outcome?.id||"Selection";
}
function dateKey(value){
  const date=new Date(value);
  if(!Number.isFinite(date.getTime()))return "";
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Jakarta",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date);
  const part=name=>parts.find(item=>item.type===name)?.value||"";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
function scheduleLabel(value){
  const date=new Date(value);
  if(!Number.isFinite(date.getTime()))return "Jadwal belum tersedia";
  return new Intl.DateTimeFormat("id-ID",{timeZone:"Asia/Jakarta",weekday:"short",day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"}).format(date);
}
function isHandicapMarket(market){
  return String(market?.marketCode||"")==="SOCCER_ASIAN_HANDICAP_2WAY";
}
function linePresentation(outcome,market){
  if(outcome?.line==null||String(outcome.line).trim()==="")return null;
  let text=String(outcome.line).trim();
  const numeric=Number(text);
  if(isHandicapMarket(market,outcome)&&Number.isFinite(numeric)){
    if(numeric>0){if(!text.startsWith("+"))text=`+${text}`;return {text,className:"is-positive"};}
    if(numeric<0)return {text,className:"is-negative"};
  }
  return {text,className:"is-neutral"};
}
function oddsPresentation(value){
  const decimal=Number(value);
  if(!Number.isFinite(decimal)||decimal<=1)return {text:"—",className:"is-invalid"};
  let displayed=decimal;
  if(oddsFormat==="hong-kong")displayed=decimal-1;
  else if(oddsFormat==="indo")displayed=decimal>=2?decimal-1:-1/(decimal-1);
  else if(oddsFormat==="malay")displayed=decimal>=2?1/(decimal-1):-(decimal-1);
  return {text:oddsFormat==="decimal"?decimal.toFixed(2):`${displayed<0?"-":displayed>0&&oddsFormat==="indo"?"+":""}${Math.abs(displayed).toFixed(2)}`,className:displayed<0?"is-negative":"is-positive"};
}
function formatOdds(value){return oddsPresentation(value).text;}
function compactScheduleLabel(value){const date=new Date(value);if(!Number.isFinite(date.getTime()))return "Jadwal —";return new Intl.DateTimeFormat("id-ID",{timeZone:"Asia/Jakarta",day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(date).replace(",","");}
function marketTitle(market){
  const code=String(market?.marketCode||"");
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY")return "HDP";
  if(code==="SOCCER_TOTALS_2WAY")return "O/U";
  if(code==="SOCCER_1X2_3WAY")return "1X2";
  return marketDisplayName(market);
}
function marketSubtitle(market){
  const code=String(market?.marketCode||"");
  const period=marketPeriod(market)||"FT";
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY")return `HANDICAP · ${period}`;
  if(code==="SOCCER_TOTALS_2WAY")return `TOTAL GOL · ${period}`;
  if(code==="SOCCER_1X2_3WAY")return period==="HT"?"HASIL BABAK PERTAMA · HT":"HASIL AKHIR · FT";
  return market?.live===true?"LIVE":period==="HT"?"PASAR BABAK PERTAMA":"PASAR TERSEDIA";
}
function validOutcomeCount(event){
  return (event?.markets||[]).reduce((total,market)=>total+(market.books||[]).reduce((n,book)=>n+(book.outcomes||[]).filter(outcome=>isValidOdds(outcome.oddsDecimal)).length,0),0);
}
function verifiedOutcomeCount(event){
  return (event?.markets||[]).reduce((total,market)=>total+(market.books||[]).reduce((n,book)=>n+(book.outcomes||[]).filter(outcome=>outcome.bettable===true&&isValidOdds(outcome.oddsDecimal)).length,0),0);
}
function renderMarketPanel(event,market,{allBooks=false,compact=false}={}){
  const panel=el("section","market-card");
  panel.dataset.marketId=String(market?.internalMarketId||"");
  const header=el("div","market-head");
  const title=el("div");
  title.append(el("strong","",compact?marketTitle(market):marketTitle(market)));
  title.append(el("small","",compact?`Odds · ${marketPeriod(market)}`:marketSubtitle(market)));
  header.append(title);panel.append(header);
  const books=Array.isArray(market.books)?market.books:[];
  const primaryBook=selectPrimaryBook(market);
  const visibleBooks=allBooks?(expectedOutcomeCount(market)?books.filter(book=>hasCompleteOutcomes(book,market)):books):(expectedOutcomeCount(market)?(primaryBook?[primaryBook]:[]):books.slice(0,1));
  if(!visibleBooks.length){
    panel.append(el("div","price-incomplete","Harga belum lengkap"));
    return panel;
  }
  visibleBooks.forEach((book,index)=>{
    const block=el("div","book-block");
    if(!compact)block.append(el("div","book-label",book.name||book.id||`PASAR ${index+1}`));
    const outcomes=el("div","outcomes");
    (book.outcomes||[]).filter(outcome=>isValidOdds(outcome?.oddsDecimal)).forEach(outcome=>{
      const expiry=market?.oddsExpiresAt?Date.parse(market.oddsExpiresAt):NaN;
      const selectable=outcome.bettable===true&&market.isActive!==false&&event.betstopActive!==true&&
        (!Number.isFinite(expiry)||expiry>Date.now())&&Boolean(event.id&&market.key&&book.id&&outcome.selectionKey);
      const item=selectable?el("button","outcome outcome-select"):el("span","outcome is-display-only");
      if(!selectable){
        item.classList.add("is-locked");
        item.title="Odds terkunci: market tidak aktif, betstop, kedaluwarsa, atau penerimaan taruhan belum siap.";
      }
      if(selectable){
        item.type="button";
        item.dataset.eventId=event.id;
        item.dataset.internalMarketKey=market.key;
        item.dataset.priceSourceId=book.id;
        item.dataset.internalSelectionKey=outcome.selectionKey;
        const selected=selectedLegs.get(event.id);
        item.dataset.selected=String(Boolean(selected&&selected.internalSelectionKey===outcome.selectionKey&&selected.internalMarketKey===market.key&&selected.priceSourceId===book.id));
        if(item.dataset.selected==="true")item.classList.add("selected");
        item.addEventListener("click",()=>toggleSelection(event,market,book,outcome));
      }
      const copy=el("span","outcome-copy");
      const line=linePresentation(outcome,market);
      copy.append(el("span","outcome-label",compact?compactOutcomeLabel(market,outcome):outcomeDisplayName(outcome,event)));
      if(line)copy.append(el("span",`line-value ${line.className}`,line.text));
      const price=el("b","",formatOdds(outcome.oddsDecimal));
      const indicator=oddsChangeIndicator(event,market,book,outcome);
      item.setAttribute("aria-label",`${outcomeDisplayName(outcome,event)} ${line?.text||""} odds ${outcome.oddsDecimal}`.trim());
      item.append(copy,price);
      if(indicator)item.append(indicator);
      outcomes.append(item);
    });
    if(!outcomes.childElementCount)outcomes.append(el("span",compact?"price-incomplete":"book-label","Belum ada outcome berodds"));
    block.append(outcomes);panel.append(block);
  });
  return panel;
}
function marketHasBettableOutcome(market){
  return (market?.books||[]).some(book=>(book.outcomes||[]).some(outcome=>outcome.bettable===true&&isValidOdds(outcome.oddsDecimal)));
}
function eventMatchesSearch(event,query){
  if(!query)return true;
  const haystack=[event.home,event.away,event.competition,event.status,event.id].filter(Boolean).join(" ").toLocaleLowerCase("id-ID");
  return haystack.includes(query);
}
function isLiveEvent(event){
  return ["started","live","inprogress","in_progress","1st_period","2nd_period","halftime","paused"]
    .includes(String(event?.status||"").toLowerCase());
}
function eventsForTab(tab){
  if(tab==="live")return allEvents.filter(event=>isLiveEvent(event)||(event.markets||[]).some(market=>market.live===true));
  if(tab==="today"){
    const today=dateKey(Date.now());
    return allEvents.filter(event=>dateKey(event.scheduled)===today);
  }
  if(tab==="outright")return [];
  return allEvents.slice();
}
function eventsMatchingPeriod(events,period,tab="early"){
  if(tab==="live")return events;
  const fixtureOnly=events.filter(event=>!Array.isArray(event.markets)||event.markets.length===0);
  const withMarkets=events.filter(event=>Array.isArray(event.markets)&&event.markets.length>0);
  if(period==="HT")return [...fixtureOnly,...withMarkets.filter(event=>hasPeriodBlock(event,"HT"))];
  if(period==="FT")return [...fixtureOnly,...withMarkets.filter(event=>hasFullTimeBlock(event))];
  if(tab==="today"||tab==="early")return [...fixtureOnly,...withMarkets.filter(event=>hasFullTimeBlock(event))];
  return events;
}
function updateTabCounts(){
  const selectedPeriod=periodFilterSelect?.value||"all";
  const counts={
    live:eventsMatchingPeriod(eventsForTab("live"),selectedPeriod,"live").length,
    today:eventsMatchingPeriod(eventsForTab("today"),selectedPeriod,"today").length,
    early:eventsMatchingPeriod(eventsForTab("early"),selectedPeriod,"early").length,
    outright:0
  };
  document.querySelectorAll("[data-market-tab]").forEach(button=>{
    const tab=button.dataset.marketTab;
    const count=document.querySelector(`#count-${tab}`);
    if(count)count.textContent=String(counts[tab]??0);
    const active=tab===activeTab;
    button.classList.toggle("is-active",active);
    button.setAttribute("aria-pressed",String(active));
  });
}
function renderEventList(){
  const query=String(searchInput?.value||"").trim().toLocaleLowerCase("id-ID");
  let events=eventsForTab(activeTab).filter(event=>eventMatchesSearch(event,query));
  const selectedDate=String(dateFilterInput?.value||"");
  if(selectedDate)events=events.filter(event=>dateKey(event.scheduled)===selectedDate);
  const selectedPeriod=periodFilterSelect?.value||"all";
  events=eventsMatchingPeriod(events,selectedPeriod,activeTab);
  events.sort((a,b)=>new Date(a.scheduled||0)-new Date(b.scheduled||0));
  root.replaceChildren();
  const htOnlyCount=eventsForTab(activeTab)
    .filter(event=>eventMatchesSearch(event,query))
    .filter(event=>hasPeriodBlock(event,"HT")&&!hasFullTimeBlock(event)).length;
  if(htOnlyCount>0){
    const info=el("button","ht-only-notice",`+${htOnlyCount} pertandingan hanya Babak 1`);
    info.type="button";
    info.addEventListener("click",()=>{
      if(periodFilterSelect)periodFilterSelect.value="HT";
      renderEventList();
      updateTabCounts();
    });
    root.append(info);
  }
  if(!events.length){
    const messages={
      live:["Belum ada pertandingan live terdeteksi","Tab LIVE menampilkan skor dan timeline terakhir dari Soccer v4. Odds in-play belum dibuka; data yang tampil bukan streaming real-time."],
      outright:["Pasar outright belum tersedia","Feed saat ini tidak mengirimkan kategori outright. Tidak ada data contoh yang ditampilkan."],
      today:["Belum ada pertandingan hari ini","Belum ada pertandingan berodds yang dijadwalkan hari ini menurut waktu Indonesia Barat."],
      early:["Pertandingan tidak ditemukan","Ubah kata pencarian atau filter market untuk melihat data yang tersedia."]
    };
    const [heading,description]=messages[activeTab]||messages.early;
    const empty=el("div","empty");empty.append(el("strong","",heading),document.createTextNode(description));root.append(empty);return;
  }
  groupEventsByCompetition(events).forEach(group=>{
    const section=el("details","league-group");
    section.open=true;
    const summary=el("summary","league-heading");
    summary.append(el("strong","",group.competition),el("span","league-count",String(group.events.length)));
    section.append(summary);
    const list=el("div","league-events");
    group.events.forEach(event=>list.append(renderEvent(event)));
    section.append(list);root.append(section);
  });
  syncSelectionButtons();
}

function readinessReasonText(reason){
  const messages={
    RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT:"Cadangan risiko belum cukup untuk menjamin potensi profit maksimum satu tiket.",
    RISK_RESERVE_ACCOUNT_UNAVAILABLE:"Akun cadangan risiko tidak tersedia.",
    SOCCER_RESULTS_WORKER_DISABLED:"Worker hasil Soccer v4 belum diaktifkan.",
    SOCCER_RESULTS_CONFIGURATION_INVALID:"Konfigurasi feed hasil Soccer v4 tidak valid.",
    SOCCER_RESULTS_WORKER_UNHEALTHY:"Worker hasil pertandingan melaporkan gangguan.",
    SOCCER_FIXTURE_FEED_UNHEALTHY:"Feed fixture/timeline Soccer v4 belum sehat atau belum lengkap.",
    INTERNAL_ODDS_MODEL_UNHEALTHY:"Mesin odds internal belum sehat atau belum memiliki heartbeat terbaru.",
    SETTLEMENT_WORKER_UNHEALTHY:"Worker settlement belum sehat atau heartbeat sudah kedaluwarsa.",
    SPORTSBOOK_SETTLEMENT_LIQUIDITY_BLOCKED:"Settlement tertahan karena pemeriksaan likuiditas.",
    SPORTSBOOK_RESULT_REVIEW_STATE_UNAVAILABLE:"Status review koreksi hasil tidak dapat dibaca.",
    BET_ACCEPTANCE_DISABLED:"Penerimaan taruhan masih dinonaktifkan oleh gerbang keamanan.",
    SETTLEMENT_ENGINE_DISABLED:"Mesin settlement masih dinonaktifkan.",
    NO_ACTIVE_INTERNAL_ODDS:"Belum ada odds internal yang segar dan dapat dipasang.",
    SINGLE_BET_LIMITS_NOT_CONFIGURED:"Konfigurasi batas taruhan tunggal belum lengkap atau tidak valid.",
    PARLAY_BET_LIMITS_NOT_CONFIGURED:"Konfigurasi batas mix parlay belum lengkap atau tidak valid.",
    MIN_STAKE_NOT_CONFIGURED:"Batas minimum taruhan belum dikonfigurasi.",
    MAX_STAKE_NOT_CONFIGURED:"Batas maksimum taruhan belum dikonfigurasi.",
    MAX_PAYOUT_NOT_CONFIGURED:"Batas maksimum payout belum dikonfigurasi."
  };
  return messages[reason]||String(reason||"").replaceAll("_"," ").toLowerCase();
}
function preview(){
  const stake=Number(stakeInput.value);
  const odds=[...selectedLegs.values()].map(leg=>decimalOddsToMicros(leg.expectedOdds));
  if(!Number.isSafeInteger(stake)||stake<=0||!odds.length||odds.some(value=>value===null||value<=1_000_000n))return null;
  const numerator=odds.reduce((total,value)=>total*value,1n);
  const totalOddsMicros=numerator/(1_000_000n**BigInt(odds.length-1));
  const payout=(BigInt(stake)*totalOddsMicros)/1_000_000n;
  if(payout>BigInt(Number.MAX_SAFE_INTEGER))return null;
  const payoutIdr=Number(payout);
  const limits=getCurrentBetLimits();
  const typeLabel=limits.type==="parlay"?"Mix parlay":"Tunggal";
  if(!isValidLimitSet(limits)){
    return {stake,totalOdds:Number(totalOddsMicros)/1_000_000,payout:payoutIdr,
      withinLimits:false,limitMessage:"Konfigurasi batas taruhan "+typeLabel+" belum tersedia dari server."};
  }
  const withinStakeLimits=stake>=limits.minStakeIdr&&stake<=limits.maxStakeIdr;
  const withinPayoutLimit=payoutIdr<=limits.maxPayoutIdr;
  const limitMessage=!withinStakeLimits
    ?`Nominal taruhan ${typeLabel} harus antara ${money(limits.minStakeIdr)} dan ${money(limits.maxStakeIdr)}.`
    :!withinPayoutLimit
      ?`Potensi payout ${typeLabel} melebihi batas maksimum ${money(limits.maxPayoutIdr)}.`
      :null;
  return {stake,totalOdds:Number(totalOddsMicros)/1_000_000,payout:payoutIdr,withinLimits:withinStakeLimits&&withinPayoutLimit,limitMessage};
}
function renderBetslip(){
  betslipSelections.replaceChildren();
  const legs=[...selectedLegs.values()];
  if(slipCountEl)slipCountEl.textContent=String(legs.length);
  if(mobileSlipCountEl)mobileSlipCountEl.textContent=String(legs.length);
  updateStakeInputLimits();
  if(!legs.length)betslipSelections.append(el("p","betslip-empty","Pilih outcome yang memiliki tanda dapat dipasang untuk mulai."));
  for(const leg of legs){
    const row=el("div","slip-leg");
    const info=el("div","slip-leg-info");
    info.append(el("strong","",leg.eventLabel));
    info.append(el("span","",`${leg.selectionLabel} · ${leg.marketLabel} · ${leg.priceSourceLabel}`));
    row.append(info);
    if(leg.priceChanged||leg.priceSuspended){
      const warning=el("div","slip-price-warning",leg.priceSuspended
        ?"🔒 Market ditangguhkan, betstop, kedaluwarsa, atau gerbang penerimaan taruhan terkunci."
        :`Harga berubah menjadi ${Number(leg.pendingOdds).toFixed(2)}. Setujui harga baru sebelum memasang taruhan.`);
      row.append(warning);
      if(leg.priceChanged&&!leg.priceSuspended){
        const accept=el("button","slip-accept-price","Setujui harga baru");
        accept.type="button";
        accept.addEventListener("click",()=>acceptSelectedLegPrice(leg.sportEventId));
        row.append(accept);
      }
    }
    const price=el("b","",Number(leg.expectedOdds).toFixed(2));
    const remove=el("button","slip-remove","×");
    remove.type="button";remove.setAttribute("aria-label","Hapus pilihan");
    remove.addEventListener("click",()=>{selectedLegs.delete(leg.sportEventId);renderBetslip();syncSelectionButtons();});
    row.append(price,remove);betslipSelections.append(row);
  }
  const summary=preview();
  totalOddsEl.textContent=`Total odds: ${summary?summary.totalOdds.toFixed(4):"—"}`;
  payoutEl.textContent=`Potensi payout: ${summary?money(summary.payout):"—"}`;
  betslipSummary.querySelector(".limit-warning")?.remove();
  if(summary&&!summary.withinLimits)betslipSummary.append(el("p","limit-warning",summary.limitMessage));
  const loggedIn=Boolean(localStorage.getItem("gasterus_token"));
  submitBet.disabled=!betAcceptanceEnabled||!legs.length||!summary||!summary.withinLimits||selectedLegsNeedReview();
  submitBet.textContent=selectedLegsNeedReview()?"Konfirmasi harga dulu":!betAcceptanceEnabled?"Taruhan belum aktif":loggedIn?"Pasang taruhan":"Login untuk bertaruh";
  betslipStatus.textContent=!betAcceptanceEnabled
    ?`Taruhan terkunci. ${betAcceptanceReasons.map(readinessReasonText).join(" ")}`
    :selectedLegsNeedReview()?"Harga pilihan berubah atau market ditangguhkan. Periksa dan setujui harga terbaru sebelum melanjutkan."
    :loggedIn?"Periksa pilihan dan nominal sebelum mengirim tiket.":"Login untuk mengirim tiket.";
}
function toggleSelection(event,market,book,outcome){
  // Selection and payout preview remain available while real-money acceptance is gated.
  const expiry=market?.oddsExpiresAt?Date.parse(market.oddsExpiresAt):NaN;
  if(outcome.bettable!==true||market?.isActive===false||event?.betstopActive===true||
    (Number.isFinite(expiry)&&expiry<=Date.now()))return;
  const hadSelections=selectedLegs.size>0;
  if(selectedLegs.has(event.id)){
    const old=selectedLegs.get(event.id);
    if(old.internalSelectionKey===outcome.selectionKey&&old.internalMarketKey===market.key&&old.priceSourceId===book.id){
      selectedLegs.delete(event.id);
    }else{
      selectedLegs.set(event.id,makeLeg(event,market,book,outcome));
    }
  }else{
    if(selectedLegs.size>=10){betslipStatus.textContent="Maksimal 10 pertandingan dalam satu tiket.";return;}
    selectedLegs.set(event.id,makeLeg(event,market,book,outcome));
  }
  renderBetslip();
  syncSelectionButtons();
  if(!hadSelections&&selectedLegs.size>0)betslip.scrollIntoView({behavior:"smooth",block:"start"});
}
function syncSelectionButtons(){
  document.querySelectorAll(".outcome-select").forEach(button=>{
    const selected=selectedLegs.get(button.dataset.eventId);
    const active=Boolean(selected&&selected.internalMarketKey===button.dataset.internalMarketKey&&
      selected.priceSourceId===button.dataset.priceSourceId&&selected.internalSelectionKey===button.dataset.internalSelectionKey);
    button.classList.toggle("selected",active);
    button.dataset.selected=String(active);
  });
}
function makeLeg(event,market,book,outcome){
  const line=linePresentation(outcome,market);
  const lineLabel=line?` (${line.text})`:"";
  return {
    sportEventId:event.id,
    internalMarketKey:market.key,
    priceSourceId:book.id,
    internalSelectionKey:outcome.selectionKey,
    internalMarketId:outcome.internalMarketId,
    internalSelectionId:outcome.internalSelectionId,
    expectedOdds:String(outcome.oddsDecimal),
    eventLabel:[event.home,event.away].filter(Boolean).join(" vs ")||event.id,
    marketLabel:marketDisplayName(market),
    priceSourceLabel:book.name||"GASTERUS Internal",
    selectionLabel:`${outcomeDisplayName(outcome,event)}${lineLabel}`
  };
}
function marketKind(market){
  const code=String(market?.marketCode||"");
  if(code==="SOCCER_ASIAN_HANDICAP_2WAY")return "hdp";
  if(code==="SOCCER_TOTALS_2WAY")return "ou";
  if(code==="SOCCER_1X2_3WAY")return "1x2";
  return null;
}
function hasPeriodBlock(event,period){
  return (event?.markets||[]).some(market=>{
    if(marketPeriod(market)!==period)return false;
    const kind=marketKind(market);
    if(!kind)return false;
    const book=primaryMarketBook(market);
    if(!book)return false;
    if(kind==="hdp"||kind==="ou")return lineGroups(market,kind,period).length>0;
    return book.outcomes.some(outcome=>isValidOdds(outcome?.oddsDecimal)&&Boolean(outcomeSide(outcome,"1x2")));
  });
}
function hasFullTimeBlock(event){return hasPeriodBlock(event,"FT");}
function outcomeSide(outcome,kind){const type=String(outcome?.type||"").toLowerCase();if(kind==="ou")return type==="over"?"over":type==="under"?"under":null;if(kind==="1x2")return type==="home"?"home":type==="away"?"away":type==="draw"?"draw":null;if(["home","home_handicap","1"].includes(type))return "home";if(["away","away_handicap","2"].includes(type))return "away";return null;}
function primaryMarketBook(market){const book=selectPrimaryBook(market);return book&&Array.isArray(book.outcomes)?book:null;}
function lineGroups(markets,kind,period){const rows=Array.isArray(markets)?markets:markets?[markets]:[];const groups=new Map();for(const market of rows){const book=primaryMarketBook(market);if(!book)continue;for(const outcome of book.outcomes){if(!isValidOdds(outcome?.oddsDecimal))continue;const side=outcomeSide(outcome,kind);if(!side)continue;const raw=Number(outcome.line);if(!Number.isFinite(raw))continue;const key=(kind==="hdp"?Math.abs(raw):raw).toFixed(3);if(!groups.has(key))groups.set(key,{value:kind==="hdp"?Math.abs(raw):raw,items:{},market,book});groups.get(key).items[side]=outcome;}}return [...groups.values()].filter(group=>kind==="hdp"?group.items.home&&group.items.away:group.items.over&&group.items.under).sort((x,y)=>x.value-y.value);}
function handicapFavoredSide(market){const book=primaryMarketBook(market);for(const outcome of book?.outcomes||[]){if(!isValidOdds(outcome?.oddsDecimal)||!Number.isFinite(Number(outcome.line))||Number(outcome.line)>=0)continue;const side=outcomeSide(outcome,"hdp");if(side)return side;}return null;}
function makeMatrixSelection(event,market,book,outcome,kind,marker){const expiry=market?.oddsExpiresAt?Date.parse(market.oddsExpiresAt):NaN;const selectable=outcome?.bettable===true&&market?.isActive!==false&&event?.betstopActive!==true&&(!Number.isFinite(expiry)||expiry>Date.now())&&Boolean(event.id&&market?.key&&book?.id&&outcome.selectionKey);const item=selectable?el("button","sb-odds-button outcome-select"):el("span","sb-odds-button is-display-only");if(!selectable){item.classList.add("is-locked");item.title="Odds terkunci: market tidak aktif, betstop, kedaluwarsa, atau penerimaan taruhan belum siap.";}if(selectable){item.type="button";item.dataset.eventId=event.id;item.dataset.internalMarketKey=market.key;item.dataset.priceSourceId=book.id;item.dataset.internalSelectionKey=outcome.selectionKey;const selected=selectedLegs.get(event.id);item.dataset.selected=String(Boolean(selected&&selected.internalSelectionKey===outcome.selectionKey&&selected.internalMarketKey===market.key&&selected.priceSourceId===book.id));if(item.dataset.selected==="true")item.classList.add("selected");item.addEventListener("click",()=>toggleSelection(event,market,book,outcome));}const line=kind==="1x2"?null:linePresentation(outcome,market);if(line)item.append(el("span","sb-line-value",line.text));const price=oddsPresentation(outcome.oddsDecimal);item.append(el("b",`sb-odds-value ${price.className}`,price.text));const indicator=oddsChangeIndicator(event,market,book,outcome);if(indicator)item.append(indicator);item.setAttribute("aria-label",`${marker} ${line?.text||""} odds ${outcome.oddsDecimal}`.trim());const row=el("div","sb-selection-row");row.append(el("span","sb-side-label",marker),item);return row;}
function renderMatrixColumn(event,markets,kind,period){if(!markets.length)return null;const market=markets[0];const book=primaryMarketBook(market);if(!book)return null;const label=period==="HT"?"B1":"BP";const titles={hdp:`Handicap ${label}`,ou:`Atas/Bawah ${label}`,"1x2":`1X2 ${label}`};const column=el("section",`sb-market-column sb-market-${kind}`);column.dataset.marketKind=kind;column.append(el("h4","sb-market-title",titles[kind]));if(kind==="1x2"){const order=[["home","H"],["away","A"],["draw","D"]];const outcomes=order.map(([side])=>book.outcomes.find(outcome=>outcomeSide(outcome,kind)===side&&isValidOdds(outcome?.oddsDecimal))).filter(Boolean);outcomes.forEach(outcome=>column.append(makeMatrixSelection(event,market,book,outcome,kind,({home:"H",away:"A",draw:"D"})[outcomeSide(outcome,kind)])));return outcomes.length?column:null;}const groups=lineGroups(markets,kind,period);if(!groups.length)return null;column.dataset.lineCount=String(groups.length);const lines=el("div","sb-lines-grid");groups.forEach(group=>{const lineColumn=el("div","sb-line-column");lineColumn.dataset.line=String(group.value);const order=kind==="hdp"?[["home","H"],["away","A"]]:[["over","O"],["under","U"]];order.forEach(([side,marker])=>{const outcome=group.items[side];if(outcome)lineColumn.append(makeMatrixSelection(event,group.market,group.book,outcome,kind,marker));});lines.append(lineColumn);});column.append(lines);return column;}
function renderPeriodBlock(event,markets,period){const byKind={hdp:[],ou:[], "1x2":[]};for(const market of markets){if(marketPeriod(market)!==period)continue;const kind=marketKind(market);if(kind&&byKind[kind])byKind[kind].push(market);}const columns=["hdp","ou","1x2"].map(kind=>renderMatrixColumn(event,byKind[kind],kind,period)).filter(Boolean);if(!columns.length)return null;const block=el("section",`sb-period-block sb-period-${period.toLowerCase()} sb-columns-${columns.length}`);if(period==="HT"&&columns.length===1&&columns[0].dataset.marketKind==="1x2"&&(periodFilterSelect?.value||"all")==="all")block.classList.add("sb-period-single-1x2");block.append(el("div","sb-period-heading",period==="HT"?"BABAK PERTAMA · B1":"BABAK PENUH · BP"));const grid=el("div","sb-period-grid");columns.forEach(column=>grid.append(column));block.append(grid);return {element:block,markets:Object.values(byKind).flat()};}
function detailTabsForMarkets(markets){
  const available=Array.isArray(markets)?markets:[];
  const has=predicate=>available.some(predicate);
  return [
    ["all","Semua",available.length>0],
    ["handicap","HDP & O/U",has(market=>["hdp","ou"].includes(marketKind(market)))],
    ["1x2","1X2",has(market=>marketKind(market)==="1x2")],
    ["ht","Babak 1",has(market=>marketPeriod(market)==="HT")]
  ].filter(([,label,visible])=>visible).map(([key,label])=>[key,label]);
}
function renderEvent(event){
  const card=el("article","event sb-event-card");
  const selectedPeriod=periodFilterSelect?.value||"all";
  const markets=(event.markets||[]).filter(market=>selectedPeriod==="all"||marketPeriod(market)===selectedPeriod)
    .filter(market=>marketFilterSelect?.value!=="bettable"||marketHasBettableOutcome(market));
  const isLive=isLiveEvent(event)||markets.some(market=>market.live===true);
  const today=dateKey(event.scheduled)===dateKey(Date.now());
  const top=el("div","sb-event-top "+(isLive?"is-live":"is-prematch"));
  top.append(el("strong","sb-event-state",isLive?(event.stale?"SKOR TERAKHIR":"LANGSUNG"):today?"HARI INI":"PASAR AWAL"));
  top.append(el("span","sb-event-competition",event.competition||"Kompetisi belum tersedia"));
  card.append(top);
  const mainHdp=markets.find(market=>marketPeriod(market)==="FT"&&marketKind(market)==="hdp")||
    markets.find(market=>marketPeriod(market)==="HT"&&marketKind(market)==="hdp")||null;
  const favored=handicapFavoredSide(mainHdp);
  const teams=el("div","sb-team-row");
  teams.append(el("strong","sb-team-name sb-home "+(favored==="home"?"is-giver":""),event.home||"Home"));
  if(isLive&&event.liveScore){
    teams.append(el("strong","sb-live-score",event.liveScore.home+" - "+event.liveScore.away));
  }else{
    teams.append(el("time","sb-kickoff",compactScheduleLabel(event.scheduled)));
  }
  teams.append(el("strong","sb-team-name sb-away "+(favored==="away"?"is-giver":""),event.away||"Away"));
  card.append(teams);
  if(event.fixtureFresh===false){
    const status=el("div","sb-fixture-odds-status is-stale");
    status.append(el("strong","","DATA PERTANDINGAN TERTUNDA"));
    status.append(el("span","","Fixture berasal dari pembaruan terakhir. Odds tidak ditampilkan karena data melewati batas freshness 15 menit."));
    card.append(status);
  }else if(event.oddsAvailable!==true){
    const status=el("div","sb-fixture-odds-status");
    status.append(el("strong","","ODDS BELUM TERSEDIA"));
    status.append(el("span","","Pertandingan tersedia, tetapi belum ada market internal aktif yang lolos validasi."));
    card.append(status);
  }
  if(isLive){
    const meta=el("div","sb-live-meta");
    meta.append(el("strong",event.stale?"sb-live-stale":"sb-live-fresh",event.stale?"DATA TERTUNDA":"UPDATE TERBARU"));
    meta.append(el("small","",event.sourceUpdatedAt?"Sumber: "+scheduleLabel(event.sourceUpdatedAt):"Waktu sumber tidak tersedia"));
    if(event.betstopActive)meta.append(el("strong","sb-live-betstop","BETSTOP"));
    card.append(meta);
    if(Array.isArray(event.timeline)&&event.timeline.length){
      const timeline=el("div","sb-live-timeline");
      event.timeline.slice(0,4).forEach(item=>{
        const when=item.occurredAt?compactScheduleLabel(item.occurredAt):String(item.period||"");
        const description=String(item.description||item.eventType||"Insiden");
        timeline.append(el("span","sb-live-timeline-item",(when+" "+description).trim()));
      });
      card.append(timeline);
    }
  }
  const displayed=new Set();
  ["FT","HT"].forEach(period=>{
    const result=renderPeriodBlock(event,markets,period);
    if(result){card.append(result.element);result.markets.forEach(market=>displayed.add(market));}
  });
  const extras=markets.filter(market=>!displayed.has(market));
  if(extras.length){
    const footer=el("div","sb-event-footer");
    const more=el("button","event-more",extras.length+" +");
    more.type="button";
    more.setAttribute("aria-label","Lihat "+extras.length+" market tambahan");
    more.addEventListener("click",()=>openEventDetails(event,extras));
    footer.append(more);card.append(footer);
  }
  return card;
}
function openEventDetails(event,availableMarkets=null){
  if(!detailDialog||!detailTitle||!detailContent)return;
  detailTitle.textContent=[event.home,event.away].filter(Boolean).join(" vs ")||event.id;
  detailContent.replaceChildren();
  const markets=(Array.isArray(availableMarkets)?availableMarkets:(event.markets||[])).slice().sort((a,b)=>{
    const order={"SOCCER_ASIAN_HANDICAP_2WAY":0,"SOCCER_TOTALS_2WAY":1,"SOCCER_1X2_3WAY":2};
    return (order[String(a.marketCode)]??9)-(order[String(b.marketCode)]??9);
  });
  const tabs=detailTabsForMarkets(markets);
  let activeDetailTab="all";
  const tabBar=el("div","detail-market-tabs");
  const marketList=el("div","detail-market-list");
  const renderDetails=()=>{
    marketList.replaceChildren();
    const matches=markets.filter(market=>{
      const kind=marketKind(market),period=marketPeriod(market);
      if(activeDetailTab==="handicap")return kind==="hdp"||kind==="ou";
      if(activeDetailTab==="1x2")return kind==="1x2";
      if(activeDetailTab==="ht")return period==="HT";
      return true;
    });
    const verified=matches.filter(market=>marketHasBettableOutcome(market));
    const displayOnly=matches.filter(market=>!marketHasBettableOutcome(market));
    verified.forEach(market=>marketList.append(renderMarketPanel(event,market,{allBooks:true})));
    if(displayOnly.length){
      marketList.append(el("h3","display-only-heading","Hanya tampilan (belum bisa dipasang)"));
      displayOnly.forEach(market=>marketList.append(renderMarketPanel(event,market,{allBooks:true})));
    }
    if(!matches.length)marketList.append(el("div","price-incomplete","Tidak ada market pada kategori ini."));
  };
  tabs.forEach(([key,label])=>{
    const button=el("button","detail-market-tab",label);
    button.type="button";
    button.setAttribute("aria-pressed",String(key==="all"));
    button.addEventListener("click",()=>{
      activeDetailTab=key;
      tabBar.querySelectorAll("button").forEach(item=>item.setAttribute("aria-pressed",String(item===button)));
      renderDetails();
    });
    tabBar.append(button);
  });
  detailContent.append(tabBar,marketList);
  renderDetails();
  if(typeof detailDialog.showModal==="function")detailDialog.showModal();
  else detailDialog.setAttribute("open","");
}
function renderTicket(ticket){
  const card=el("article","ticket-card");
  const header=el("div","ticket-head");
  header.append(el("strong","",ticket.invoice));
  const status=el("span",`ticket-status status-${String(ticket.status||"").toLowerCase()}`,ticket.status);
  header.append(status);
  card.append(header);
  card.append(el("div","ticket-meta",`Dipasang ${new Date(ticket.accepted_at).toLocaleString("id-ID")} · Taruhan ${money(Number(ticket.stake))}`));
  card.append(el("div","ticket-meta",`Total odds ${Number(ticket.total_odds).toFixed(4)} · Potensi payout ${money(Number(ticket.potential_payout))}`));
  for(const leg of (ticket.legs||[])){
    const row=el("div","ticket-leg");
    const teams=[leg.home,leg.away].filter(Boolean).join(" vs ")||leg.eventId;
    row.append(el("strong","",teams));
    row.append(el("span","",`${leg.selection||leg.outcomeType||"Pilihan"}${leg.lineValue==null?"":` (${leg.lineValue})`} · ${leg.market||"Market"} · ${Number(leg.acceptedOdds).toFixed(2)} · ${leg.resultStatus}`));
    card.append(row);
  }
  return card;
}
async function loadTicketHistory(){
  if(!localStorage.getItem("gasterus_token")){
    ticketHistory.replaceChildren(el("p","betslip-empty","Login untuk melihat riwayat tiket sportsbook."));
    return;
  }
  refreshTickets.disabled=true;
  try{
    const response=await api.get("/member/sportsbook/v2/tickets?limit=10");
    const tickets=response.data?.tickets||[];
    ticketHistory.replaceChildren();
    if(!tickets.length)ticketHistory.append(el("p","betslip-empty","Belum ada tiket sportsbook."));
    else tickets.forEach(ticket=>ticketHistory.append(renderTicket(ticket)));
  }catch(error){
    ticketHistory.replaceChildren(el("p","betslip-empty",error.message||"Riwayat tiket belum dapat dimuat."));
  }finally{refreshTickets.disabled=false;}
}
async function submitTicket(){
  if(selectedLegsNeedReview()){
    betslipStatus.textContent="Harga berubah atau market ditangguhkan. Setujui harga terbaru atau hapus pilihan sebelum memasang taruhan.";
    renderBetslip();
    return;
  }
  const summary=preview();
  if(!summary||!summary.withinLimits||!selectedLegs.size)return;
  if(!localStorage.getItem("gasterus_token")){window.location.href="/index.html?redirect=%2Fsportsbook";return;}
  submitBet.disabled=true;submitBet.textContent="Memeriksa odds GASTERUS…";
  betslipStatus.textContent="Memeriksa odds internal, status pertandingan, betstop, batas risiko, saldo dan cadangan payout.";
  const requestPayload={
    stake:summary.stake,
    legs:[...selectedLegs.values()].map(({sportEventId,internalMarketId,internalSelectionId,expectedOdds})=>({
      providerEventId:sportEventId,internalMarketId,internalSelectionId,expectedOdds
    }))
  };
  const fingerprint=JSON.stringify(requestPayload);
  const idempotencyKey=getPendingTicketKey(fingerprint);
  try{
    const response=await api.post("/member/sportsbook/v2/tickets",{...requestPayload,idempotencyKey});
    const ticket=response.data||response;
    clearPendingTicketKey(fingerprint);
    const confirmation=saveTicketConfirmation(ticket);
    selectedLegs.clear();
    renderBetslip();
    syncSelectionButtons();
    const balance=Number.isFinite(confirmation.balanceAfter)
      ?` Saldo setelah transaksi: ${money(confirmation.balanceAfter)}.`:"";
    betslipStatus.textContent=`Tiket ${confirmation.invoice||ticket.invoice} diterima. Status: ${confirmation.status}.${balance}`;
    await loadTicketHistory();
  }catch(error){
    betslipStatus.textContent=error.message||"Taruhan ditolak. Muat ulang odds dan coba lagi.";
  }finally{
    submitBet.disabled=false;
    renderBetslip();
  }
}
let snapshotRefreshPromise=null;
async function fetchSportsbookSnapshot(){
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),12000);
  try{
    const response=await fetch(`${SPORTSBOOK_API_BASE}/public/sportsbook/v2/events`,{
      credentials:"same-origin",headers:{accept:"application/json"},signal:controller.signal
    });
    const payload=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(payload?.error?.message||payload?.message||"Feed belum tersedia.");
    const snapshot=payload.data||payload;
    if(!snapshot||!Array.isArray(snapshot.events)||!snapshot.events.every(event=>event&&typeof event==="object"&&Array.isArray(event.markets)))throw new Error("Respons feed tidak memiliki snapshot pertandingan yang valid.");
    return snapshot;
  }finally{clearTimeout(timeout);}
}
async function fetchLiveSportsbookSnapshot(){
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),8000);
  try{
    const response=await fetch(`${SPORTSBOOK_API_BASE}/public/sportsbook/v2/live`,{
      credentials:"same-origin",headers:{accept:"application/json"},signal:controller.signal
    });
    const payload=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(payload?.error?.message||payload?.message||"Live score belum tersedia.");
    const snapshot=payload.data||payload;
    return snapshot&&Array.isArray(snapshot.events)?snapshot:{events:[]};
  }finally{clearTimeout(timeout);}
}
function preserveSnapshotAfterFailure(background,hasValidSnapshot){
  return background===true||hasValidSnapshot===true;
}
async function refreshSnapshot({background=false}={}){
  if(snapshotRefreshPromise)return snapshotRefreshPromise;
  if(!background)refreshButton.disabled=true;
  snapshotRefreshPromise=(async()=>{
    try{
      const [snapshot,liveSnapshot]=await Promise.all([
        fetchSportsbookSnapshot(),
        fetchLiveSportsbookSnapshot().catch(()=>({events:[]}))
      ]);
      oddsSnapshotTracker.accept(snapshot.events);
      const limits=snapshot.bettingLimits||{};
      bettingLimits={single:normalizeLimitSet(limits.single),parlay:normalizeLimitSet(limits.parlay)};
      updateStakeInputLimits();
      const currentLimits=getCurrentBetLimits();
      if(isValidLimitSet(currentLimits)&&Number(stakeInput.value)<currentLimits.minStakeIdr)stakeInput.value=String(currentLimits.minStakeIdr);
      betAcceptanceReasons=Array.isArray(snapshot.betAcceptanceReasons)?snapshot.betAcceptanceReasons:[];
      if(!bettingLimits.single)betAcceptanceReasons.push("SINGLE_BET_LIMITS_NOT_CONFIGURED");
      if(!bettingLimits.parlay)betAcceptanceReasons.push("PARLAY_BET_LIMITS_NOT_CONFIGURED");
      betAcceptanceEnabled=snapshot.complete===true&&snapshot.quotaLimited!==true&&
    snapshot.betAcceptanceEnabled===true&&Boolean(bettingLimits.single&&bettingLimits.parlay);
      const eventMap=new Map(snapshot.events.map(event=>[event.id,event]));
      for(const liveEvent of liveSnapshot.events){
        const existing=eventMap.get(liveEvent.id);
        eventMap.set(liveEvent.id,{...(existing||{}),...liveEvent,markets:[]});
        selectedLegs.delete(liveEvent.id);
      }
      allEvents=[...eventMap.values()];
      updateSelectedLegPrices(snapshot.events);
      const marketCount=allEvents.reduce((total,event)=>total+(event.markets||[]).filter(market=>(market.books||[]).some(book=>(book.outcomes||[]).some(outcome=>isValidOdds(outcome.oddsDecimal)))).length,0);
      const outcomeCount=allEvents.reduce((total,event)=>total+validOutcomeCount(event),0);
      countEl.textContent=allEvents.length.toLocaleString("id-ID");
      const marketCountEl=document.querySelector("#market-count"),outcomeCountEl=document.querySelector("#outcome-count");
      if(marketCountEl)marketCountEl.textContent=marketCount.toLocaleString("id-ID");
      if(outcomeCountEl)outcomeCountEl.textContent=outcomeCount.toLocaleString("id-ID");
      updatedEl.textContent=snapshot.fetchedAt?scheduleLabel(snapshot.fetchedAt):"—";
      updateTabCounts();renderEventList();
      const complete=snapshot.complete===true&&snapshot.quotaLimited!==true&&snapshot.budgetLimited!==true&&
        (!Array.isArray(snapshot.errors)||snapshot.errors.length===0);
      const pendingDates=Array.isArray(snapshot.pendingMarketDates)?snapshot.pendingMarketDates.length:0;
      const horizonComplete=snapshot.horizonComplete!==false;
      setStatus(complete?(horizonComplete?"ready":"loading"):"error",complete?(snapshot.events.length===0?"FEED TERSINKRON — BELUM ADA ODDS AKTIF":horizonComplete?"FEED TERSINKRON":"Melengkapi cakupan event"):"FEED BELUM LENGKAP");
      notice.textContent=complete
        ?(!horizonComplete
          ?`Ada ${allEvents.length.toLocaleString("id-ID")} event dengan odds. Cakupan tanggal berikutnya masih diisi (${pendingDates} tanggal belum tersedia); daftar akan bertambah setelah feed tanggal tersebut berhasil diambil.`
          :betAcceptanceEnabled
            ?"Feed fixture Soccer v4 tersinkron. Harga diterbitkan oleh mesin internal GASTERUS; tiket memvalidasi market internal dan saldo secara atomik. Skor live ditampilkan sebagai snapshot terakhir dengan waktu sumber."
            :"Odds tersedia. Penerimaan taruhan menunggu seluruh pemeriksaan keamanan dan risiko.")
        :snapshot.quotaLimited
          ?"Feed belum lengkap karena batas kuota Sportradar. Snapshot parsial tidak dipublikasikan."
          :snapshot.budgetLimited
            ?"Feed belum lengkap karena anggaran request siklus tercapai. Snapshot parsial tidak dipublikasikan."
            :"Feed belum lengkap. Snapshot parsial tidak dianggap tersinkron dan taruhan tetap dinonaktifkan.";
      if(!betAcceptanceEnabled&&betAcceptanceReasons.length)notice.textContent+=` Alasan: ${betAcceptanceReasons.map(readinessReasonText).join(" ")}`;
      renderBetslip();
      betslipStatus.textContent=betAcceptanceEnabled
        ?"Server mengunci harga internal terbaru, memvalidasi betstop, saldo dan cadangan risiko sebelum mencatat tiket secara atomik."
        :`Taruhan terkunci. ${betAcceptanceReasons.map(readinessReasonText).join(" ")}`;
      restoreTicketConfirmation();
      return true;
    }catch(error){
      if(!preserveSnapshotAfterFailure(background,allEvents.length>0))renderEventList();
      setStatus("error","PEMBARUAN FEED GAGAL");
      notice.textContent=allEvents.length
        ?"Pembaruan feed gagal atau timeout. Snapshot terakhir yang valid tetap ditampilkan."
        :"Tidak ada data odds aktif. Sistem tidak menggunakan data contoh atau fallback.";
      if(!allEvents.length){
        betAcceptanceEnabled=false;renderBetslip();
        betslipStatus.textContent="Feed tidak tersedia. Penerimaan taruhan tetap dinonaktifkan.";
      }
      restoreTicketConfirmation();
      return false;
    }
  })();
  try{return await snapshotRefreshPromise;}
  finally{snapshotRefreshPromise=null;if(!background)refreshButton.disabled=false;}
}
function load(){setStatus("loading","Memeriksa feed");return refreshSnapshot({background:false});}
function backgroundPoll(){
  if(document.visibilityState!=="visible")return Promise.resolve(false);
  return refreshSnapshot({background:true});
}
setInterval(()=>{
  if(document.visibilityState==="visible"&&(!sportsbookSocket||sportsbookSocket.readyState!==WebSocket.OPEN))backgroundPoll();
},15000);
setInterval(()=>{
  let expired=false;
  for(const event of allEvents){
    for(const market of event.markets||[]){
      const expiry=market.oddsExpiresAt?Date.parse(market.oddsExpiresAt):NaN;
      if(Number.isFinite(expiry)&&expiry<=Date.now()&&market.isActive!==false){
        market.isActive=false;
        for(const book of market.books||[])for(const outcome of book.outcomes||[])outcome.bettable=false;
        expired=true;
      }
    }
  }
  if(expired){updateSelectedLegPrices(allEvents);renderEventList();renderBetslip();}
},1000);

function applyRealtimeSnapshot(snapshot){
  if(!snapshot||!Array.isArray(snapshot.events))return;
  oddsSnapshotTracker.accept(snapshot.events);
  const liveEvents=Array.isArray(snapshot.liveEvents)
    ?snapshot.liveEvents
    :allEvents.filter(isLiveEvent);
  const liveById=new Map(liveEvents.map(event=>[event.id,{...event,markets:[]}]));
  allEvents=[...snapshot.events.filter(event=>!liveById.has(event.id)),...liveById.values()];
  const limits=snapshot.bettingLimits||{};
  bettingLimits={single:normalizeLimitSet(limits.single),parlay:normalizeLimitSet(limits.parlay)};
  betAcceptanceReasons=Array.isArray(snapshot.betAcceptanceReasons)?snapshot.betAcceptanceReasons:[];
  betAcceptanceEnabled=snapshot.complete===true&&snapshot.quotaLimited!==true&&
    snapshot.betAcceptanceEnabled===true&&Boolean(bettingLimits.single&&bettingLimits.parlay);
  updateStakeInputLimits();
  updateSelectedLegPrices(snapshot.events);
  countEl.textContent=allEvents.length.toLocaleString("id-ID");
  const marketCount=allEvents.reduce((total,event)=>total+(event.markets||[]).filter(market=>(market.books||[]).some(book=>(book.outcomes||[]).some(outcome=>isValidOdds(outcome.oddsDecimal)))).length,0);
  const outcomeCount=allEvents.reduce((total,event)=>total+validOutcomeCount(event),0);
  const marketCountEl=document.querySelector("#market-count"),outcomeCountEl=document.querySelector("#outcome-count");
  if(marketCountEl)marketCountEl.textContent=marketCount.toLocaleString("id-ID");
  if(outcomeCountEl)outcomeCountEl.textContent=outcomeCount.toLocaleString("id-ID");
  if(snapshot.fetchedAt)updatedEl.textContent=scheduleLabel(snapshot.fetchedAt);
  updateTabCounts();renderEventList();renderBetslip();
  if(selectedLegsNeedReview())betslipStatus.textContent="Harga pilihan berubah atau market ditangguhkan. Persetujuan harga baru diperlukan.";
}
function applyLiveEvents(events){
  if(!Array.isArray(events))return;
  const liveById=new Map(events.map(event=>[event.id,{...event,markets:[]}]));
  allEvents=[
    ...allEvents.filter(event=>!isLiveEvent(event)&&!liveById.has(event.id)),
    ...liveById.values()
  ];
  updateSelectedLegPrices(allEvents);
  countEl.textContent=allEvents.length.toLocaleString("id-ID");
  updateTabCounts();renderEventList();renderBetslip();
}
function applyMarketStatus(data){
  if(!data||typeof data.eventId!=="string")return;
  const event=allEvents.find(item=>item.id===data.eventId);
  if(!event)return;
  event.betstopActive=data.betstopActive===true;
  for(const market of event.markets||[]){
    market.isActive=false;
    for(const book of market.books||[])for(const outcome of book.outcomes||[])outcome.bettable=false;
  }
  updateSelectedLegPrices(allEvents);
  renderEventList();renderBetslip();
}
function scheduleRealtimeReconnect(){
  if(reconnectTimer||!localStorage.getItem("gasterus_token"))return;
  const delay=Math.min(30_000,1_000*(2**Math.min(reconnectAttempts,5)))+Math.floor(Math.random()*400);
  reconnectAttempts++;
  setRealtimeStatus("reconnecting","Menghubungkan ulang...","Realtime terputus · mencoba kembali");
  reconnectTimer=setTimeout(()=>{reconnectTimer=null;connectRealtime();},delay);
}
async function connectRealtime(){
  if(typeof WebSocket!=="function"){setRealtimeStatus("fallback","Mode Fallback","Browser tidak mendukung WebSocket");return;}
  if(!localStorage.getItem("gasterus_token")){setRealtimeStatus("fallback","Mode Fallback","Login diperlukan untuk kanal realtime");return;}
  try{
    const response=await api.post("/sportsbook/ws-ticket",{});
    const ticket=response.data?.ticket||response.ticket;
    if(typeof ticket!=="string"||!/^[a-f0-9]{48}$/.test(ticket))throw new Error("Tiket realtime tidak valid.");
    const apiUrl=new URL(SPORTSBOOK_API_BASE,window.location.origin);
    apiUrl.pathname=apiUrl.pathname.replace(/\/api\/?$/,"")+"/ws/sportsbook";
    apiUrl.protocol=apiUrl.protocol==="https:"?"wss:":"ws:";
    apiUrl.search="";
    apiUrl.searchParams.set("ticket",ticket);
    const socket=new WebSocket(apiUrl.toString());
    sportsbookSocket=socket;
    const connectionTimeout=setTimeout(()=>{
      if(socket.readyState===WebSocket.CONNECTING)socket.close();
    },10000);
    socket.addEventListener("open",()=>{
      clearTimeout(connectionTimeout);
      reconnectAttempts=0;realtimeConnected=true;
      setRealtimeStatus("live","LIVE • Terhubung","Odds internal GASTERUS realtime");
    });
    socket.addEventListener("message",event=>{
      let message;
      try{message=JSON.parse(event.data);}catch{return;}
      if(!message||!Number.isSafeInteger(message.seq)||message.seq<=realtimeSequence)return;
      if(realtimeSequence&&message.seq>realtimeSequence+1&&message.type!=="SNAPSHOT"){
        realtimeSequence=message.seq;
        socket.send("RESYNC");
        return;
      }
      realtimeSequence=message.seq;
      if(message.type==="SNAPSHOT")applyRealtimeSnapshot(message.data);
      else if(message.type==="ODDS_DELTA")socket.send("RESYNC");
      else if(message.type==="MARKET_STATUS")applyMarketStatus(message.data);
      else if(message.type==="PING")applyLiveEvents(message.data?.liveEvents);
    });
    socket.addEventListener("close",()=>{
      clearTimeout(connectionTimeout);
      if(sportsbookSocket===socket)sportsbookSocket=null;
      realtimeConnected=false;
      setRealtimeStatus("fallback","Mode Fallback","Polling snapshot aktif sampai realtime pulih");
      scheduleRealtimeReconnect();
    });
    socket.addEventListener("error",()=>{try{socket.close();}catch{}});
  }catch(error){
    realtimeConnected=false;
    setRealtimeStatus("fallback","Mode Fallback",error.message||"Realtime tidak tersedia · polling aktif");
    scheduleRealtimeReconnect();
  }
}

stakeInput.addEventListener("input",renderBetslip);
submitBet.addEventListener("click",submitTicket);
refreshButton.addEventListener("click",load);
refreshTickets.addEventListener("click",loadTicketHistory);
searchInput?.addEventListener("input",renderEventList);
marketFilterSelect?.addEventListener("change",renderEventList);
oddsFormatSelect?.addEventListener("change",()=>{
  oddsFormat=oddsFormatSelect.value;
  renderEventList();
});
document.querySelectorAll("[data-market-tab]").forEach(button=>button.addEventListener("click",()=>{
  activeTab=button.dataset.marketTab;
  renderEventList();
  updateTabCounts();
}));
function setSlipExpanded(expanded){
  betslip.classList.toggle("is-expanded",expanded);
  betslip.classList.toggle("is-collapsed",!expanded);
  document.querySelector("#slip-toggle")?.setAttribute("aria-expanded",String(expanded));
}
document.querySelector("#slip-toggle")?.addEventListener("click",()=>{
  setSlipExpanded(!betslip.classList.contains("is-expanded"));
});
document.querySelector("#nav-matches")?.addEventListener("click",()=>{
  document.querySelector("#board")?.scrollIntoView({behavior:"smooth",block:"start"});
});
document.querySelector("#nav-slip")?.addEventListener("click",()=>{
  setSlipExpanded(true);
  betslip.scrollIntoView({behavior:"smooth",block:"end"});
});
document.querySelector("#nav-history")?.addEventListener("click",()=>{
  document.querySelector("#ticket-history-section")?.scrollIntoView({behavior:"smooth",block:"start"});
});
document.querySelector("#match-detail-close")?.addEventListener("click",()=>detailDialog?.close());
detailDialog?.addEventListener("click",event=>{if(event.target===detailDialog)detailDialog.close();});
periodFilterSelect?.addEventListener("change",()=>{renderEventList();updateTabCounts();});
periodFilterSelect?.addEventListener("change",()=>{
  document.querySelectorAll("[data-period-filter]").forEach(button=>button.setAttribute("aria-pressed",String(button.dataset.periodFilter===periodFilterSelect.value)));
});
document.querySelectorAll("[data-period-filter]").forEach(button=>button.addEventListener("click",()=>{
  if(periodFilterSelect)periodFilterSelect.value=button.dataset.periodFilter;
  document.querySelectorAll("[data-period-filter]").forEach(item=>item.setAttribute("aria-pressed",String(item===button)));
  renderEventList();updateTabCounts();
}));
dateFilterInput?.addEventListener("change",renderEventList);
renderBetslip();
updateTabCounts();
load().finally(()=>connectRealtime());
loadTicketHistory();
