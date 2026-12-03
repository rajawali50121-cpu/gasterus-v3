import { api } from "./api.js";

const root=document.querySelector("#events");
const statusEl=document.querySelector("#feed-status");
const notice=document.querySelector("#notice");
const countEl=document.querySelector("#event-count");
const updatedEl=document.querySelector("#updated-at");
const refreshButton=document.querySelector("#refresh");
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
const pendingTicketKeys=new Map();
const PENDING_TICKET_KEYS_STORAGE="gasterus_sportsbook_pending_ticket_keys_v1";
let betAcceptanceEnabled=false;
let betAcceptanceReasons=[];
let bettingLimits={minStakeIdr:10000,maxStakeIdr:1000000000,maxPayoutIdr:5000000000};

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
function el(tag,className,text){const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=String(text);return node;}
function money(value){return new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0}).format(value);}
function marketDisplayName(market){
  const id=String(market?.id||"");
  const raw=String(market?.name||"");
  const firstHalf=/first half|1st half|half.?time/i.test(raw)||raw.toLowerCase().startsWith("fh ")||raw.toLowerCase()==="fh";
  const period=firstHalf?"1H":"FT";
  if(id==="sr:market:1")return `${period} 1X2`;
  if(id==="sr:market:11")return `${period} DRAW NO BET · DISPLAY ONLY`;
  if(id==="sr:market:14")return `${period} 3-WAY HANDICAP · DISPLAY ONLY`;
  if(id==="sr:market:16")return `${period} ASIAN HANDICAP`;
  if(id==="sr:market:18")return `${period} OVER / UNDER`;
  if(firstHalf)return `1H ${raw||id}`;
  return raw||id||"Market";
}
function outcomeDisplayName(outcome,event){
  const type=String(outcome?.type||"").toLowerCase();
  const labels={home:event?.home||"Home",draw:"Draw",away:event?.away||"Away",home_handicap:event?.home||"Home",away_handicap:event?.away||"Away",over:"Over",under:"Under",odd:"Odd",even:"Even"};
  return labels[type]||outcome?.name||outcome?.type||outcome?.id||"Selection";
}
function readinessReasonText(reason){
  const messages={
    RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT:"Cadangan risiko belum cukup untuk menjamin potensi profit maksimum satu tiket.",
    RISK_RESERVE_ACCOUNT_UNAVAILABLE:"Akun cadangan risiko tidak tersedia.",
    SOCCER_LIVE_QUOTA_BUDGET_INSUFFICIENT:"Sisa kuota Soccer Trial belum cukup untuk tiket aktif.",
    ODDS_COMPARISON_QUOTA_BUDGET_INSUFFICIENT:"Sisa kuota Odds Comparison belum cukup.",
    PROVIDER_REVALIDATION_QUOTA_BUDGET_INSUFFICIENT:"Anggaran revalidasi harga provider belum cukup.",
    PROVIDER_REVALIDATION_LIVE_BUDGET_EXHAUSTED:"Anggaran revalidasi harga provider telah habis.",
    NO_VERIFIED_MARKET_MAPPINGS:"Belum ada mapping market resmi yang terverifikasi.",
    SPORTSBOOK_MARKET_MAPPING_INCOMPLETE:"Mapping 1X2, Asian Handicap dan Totals belum lengkap.",
    SETTLEMENT_WORKER_HEARTBEAT_STALE:"Worker settlement belum memberikan heartbeat terbaru.",
    SOCCER_RESULTS_HEARTBEAT_STALE:"Worker hasil pertandingan belum memberikan heartbeat terbaru.",
    SOCCER_RESULTS_WORKER_UNHEALTHY:"Worker hasil pertandingan melaporkan gangguan.",
    PROVIDER_REVALIDATION_DISABLED:"Revalidasi harga langsung ke provider belum aktif.",
    MIN_STAKE_NOT_CONFIGURED:"Batas minimum taruhan belum dikonfigurasi.",
    MAX_STAKE_NOT_CONFIGURED:"Batas maksimum taruhan belum dikonfigurasi.",
    MAX_PAYOUT_NOT_CONFIGURED:"Batas maksimum payout belum dikonfigurasi."
  };
  return messages[reason]||String(reason||"").replaceAll("_"," ").toLowerCase();
}
function preview(){
  const stake=Number(stakeInput.value);
  const odds=[...selectedLegs.values()].map(leg=>{
    const match=/^(\d+)(?:\.(\d{1,6}))?$/.exec(String(leg.expectedOdds));
    if(!match)return null;
    return BigInt(match[1])*1_000_000n+BigInt((match[2]||"").padEnd(6,"0")||"0");
  });
  if(!Number.isSafeInteger(stake)||stake<=0||!odds.length||odds.some(value=>value===null||value<=1_000_000n))return null;
  const numerator=odds.reduce((total,value)=>total*value,1n);
  const totalOddsMicros=numerator/(1_000_000n**BigInt(odds.length-1));
  const payout=(BigInt(stake)*totalOddsMicros)/1_000_000n;
  if(payout>BigInt(Number.MAX_SAFE_INTEGER))return null;
  const payoutIdr=Number(payout);
  const withinStakeLimits=stake>=bettingLimits.minStakeIdr&&stake<=bettingLimits.maxStakeIdr;
  const withinPayoutLimit=payoutIdr<=bettingLimits.maxPayoutIdr;
  const limitMessage=!withinStakeLimits
    ?`Nominal taruhan harus antara ${money(bettingLimits.minStakeIdr)} dan ${money(bettingLimits.maxStakeIdr)}.`
    :!withinPayoutLimit
      ?`Potensi payout melebihi batas maksimum ${money(bettingLimits.maxPayoutIdr)}.`
      :null;
  return {stake,totalOdds:Number(totalOddsMicros)/1_000_000,payout:payoutIdr,withinLimits:withinStakeLimits&&withinPayoutLimit,limitMessage};
}
function renderBetslip(){
  betslipSelections.replaceChildren();
  const legs=[...selectedLegs.values()];
  if(!legs.length)betslipSelections.append(el("p","betslip-empty","Pilih outcome yang memiliki tanda dapat dipasang untuk mulai."));
  for(const leg of legs){
    const row=el("div","slip-leg");
    const info=el("div","slip-leg-info");
    info.append(el("strong","",leg.eventLabel));
    info.append(el("span","",`${leg.selectionLabel} · ${leg.marketLabel} · ${leg.bookLabel}`));
    row.append(info);
    const price=el("b","",Number(leg.expectedOdds).toFixed(2));
    const remove=el("button","slip-remove","×");
    remove.type="button";remove.setAttribute("aria-label","Hapus pilihan");
    remove.addEventListener("click",()=>{selectedLegs.delete(leg.providerEventId);renderBetslip();syncSelectionButtons();});
    row.append(price,remove);betslipSelections.append(row);
  }
  const summary=preview();
  totalOddsEl.textContent=`Total odds: ${summary?summary.totalOdds.toFixed(4):"—"}`;
  payoutEl.textContent=`Potensi payout: ${summary?money(summary.payout):"—"}`;
  betslipSummary.querySelector(".limit-warning")?.remove();
  if(summary&&!summary.withinLimits)betslipSummary.append(el("p","limit-warning",summary.limitMessage));
  const loggedIn=Boolean(localStorage.getItem("gasterus_token"));
  submitBet.disabled=!betAcceptanceEnabled||!legs.length||!summary||!summary.withinLimits;
  submitBet.textContent=!betAcceptanceEnabled?"Taruhan belum aktif":loggedIn?"Pasang taruhan":"Login untuk bertaruh";
  betslipStatus.textContent=!betAcceptanceEnabled
    ?`Taruhan terkunci. ${betAcceptanceReasons.map(readinessReasonText).join(" ")}`
    :loggedIn?"Periksa pilihan dan nominal sebelum mengirim tiket.":"Login untuk mengirim tiket.";
}
function toggleSelection(event,market,book,outcome){
  // Selection and payout preview remain available while real-money acceptance is gated.
  if(outcome.bettable!==true)return;
  const hadSelections=selectedLegs.size>0;
  if(selectedLegs.has(event.id)){
    const old=selectedLegs.get(event.id);
    if(old.providerSelectionKey===outcome.selectionKey&&old.providerMarketKey===market.key&&old.providerBookId===book.id){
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
    const active=Boolean(selected&&selected.providerMarketKey===button.dataset.marketKey&&
      selected.providerBookId===button.dataset.bookId&&selected.providerSelectionKey===button.dataset.selectionKey);
    button.classList.toggle("selected",active);
    button.dataset.selected=String(active);
  });
}
function makeLeg(event,market,book,outcome){
  const line=outcome.line==null?"":String(outcome.line);
  const lineLabel=outcome.line==null?"":` ${String(outcome.type||"").toLowerCase().includes("handicap")&&Number(line)>0?`(+${line})`:`(${line})`}`;
  return {
    providerEventId:event.id,
    providerMarketKey:market.key,
    providerBookId:book.id,
    providerSelectionKey:outcome.selectionKey,
    expectedOdds:String(outcome.oddsDecimal),
    eventLabel:[event.home,event.away].filter(Boolean).join(" vs ")||event.id,
    marketLabel:marketDisplayName(market),
    bookLabel:book.name||book.id,
    selectionLabel:`${outcomeDisplayName(outcome,event)}${lineLabel}`
  };
}
function renderEvent(event){
  const card=el("article","event");
  const top=el("div","event-top");
  const left=el("div");
  const names=[event.home,event.away].filter(Boolean);
  left.append(el("div","teams",names.length===2?names.join(" vs "):event.id));
  left.append(el("div","meta",event.competition||event.status||"Pertandingan"));
  top.append(left,el("div","kickoff",event.scheduled?new Date(event.scheduled).toLocaleString("id-ID",{dateStyle:"medium",timeStyle:"short"}):"Jadwal belum tersedia"));
  card.append(top);
  const markets=el("div","markets");
  for(const market of (event.markets||[]).slice(0,8)){
    const panel=el("div","market");
    panel.append(el("div","market-name",marketDisplayName(market)));
    for(const book of (market.books||[]).slice(0,2)){
      panel.append(el("div","book",book.name||book.id));
      const outcomes=el("div","outcomes");
      for(const outcome of (book.outcomes||[])){
        const selectable=outcome.bettable===true;
        const item=selectable?el("button","outcome outcome-select"):el("span","outcome");
        if(selectable){
          item.type="button";
          item.dataset.eventId=event.id;
          item.dataset.marketKey=market.key;
          item.dataset.bookId=book.id;
          item.dataset.selectionKey=outcome.selectionKey;
          const selected=selectedLegs.get(event.id);
          item.dataset.selected=String(Boolean(selected&&selected.providerSelectionKey===outcome.selectionKey&&selected.providerMarketKey===market.key&&selected.providerBookId===book.id));
          if(item.dataset.selected==="true")item.classList.add("selected");
          item.addEventListener("click",()=>toggleSelection(event,market,book,outcome));
        }
        const outcomeLabel=outcomeDisplayName(outcome,event);
        const line=outcome.line==null?"":String(outcome.line);
        const lineLabel=outcome.line==null?"":` ${String(outcome.type||"").toLowerCase().includes("handicap")&&Number(line)>0?`(+${line})`:`(${line})`}`;
        item.append(document.createTextNode(`${outcomeLabel}${lineLabel}`));
        item.append(el("b","",Number(outcome.oddsDecimal).toFixed(2)));
        outcomes.append(item);
      }
      panel.append(outcomes);
    }
    markets.append(panel);
  }
  if(!markets.childElementCount)markets.append(el("div","empty","Harga pasar belum tersedia."));
  card.append(markets);
  return card;
}
function renderTicket(ticket){
  const card=el("article","ticket-card");
  const header=el("div","ticket-head");
  header.append(el("strong","",ticket.invoice));
  const status=el("span",`ticket-status status-${String(ticket.status||"").toLowerCase()}`,ticket.status);
  header.append(status);
  if(ticket.review_required===true)header.append(el("span","ticket-status status-review","REVIEW"));
  card.append(header);
  if(ticket.review_required===true)card.append(el("div","ticket-review-note","Hasil pertandingan mengalami pembaruan dari provider dan sedang diperiksa operator. Tidak ada perubahan saldo otomatis selama pemeriksaan."));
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
  const summary=preview();
  if(!summary||!summary.withinLimits||!selectedLegs.size)return;
  if(!localStorage.getItem("gasterus_token")){window.location.href="/index.html?redirect=%2Fsportsbook";return;}
  submitBet.disabled=true;submitBet.textContent="Memeriksa snapshot odds…";
  betslipStatus.textContent="Memeriksa harga langsung ke Sportradar, status event/market, batas risiko dan saldo.";
  const requestPayload={
    stake:summary.stake,
    legs:[...selectedLegs.values()].map(({providerEventId,providerMarketKey,providerBookId,providerSelectionKey,expectedOdds})=>({
      providerEventId,providerMarketKey,providerBookId,providerSelectionKey,expectedOdds
    }))
  };
  const fingerprint=JSON.stringify(requestPayload);
  const idempotencyKey=getPendingTicketKey(fingerprint);
  try{
    const response=await api.post("/member/sportsbook/v2/tickets",{...requestPayload,idempotencyKey});
    const ticket=response.data||response;
    clearPendingTicketKey(fingerprint);
    betslipStatus.textContent=`Tiket ${ticket.invoice} diterima. Status: ${ticket.status}. Saldo setelah transaksi: ${money(ticket.balanceAfter)}.`;
    selectedLegs.clear();renderBetslip();await loadTicketHistory();
  }catch(error){
    betslipStatus.textContent=error.message||"Taruhan ditolak. Muat ulang odds dan coba lagi.";
  }finally{
    submitBet.disabled=false;
    renderBetslip();
  }
}
async function load(){
  refreshButton.disabled=true;setStatus("loading","Memeriksa feed");
  try{
    const response=await fetch("/api/public/sportsbook/v2/events",{credentials:"same-origin",headers:{accept:"application/json"}});
    const payload=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(payload?.error?.message||payload?.message||"Feed belum tersedia.");
    const snapshot=payload.data||payload;
    const limits=snapshot.bettingLimits||{};
    bettingLimits={
      minStakeIdr:Number.isSafeInteger(Number(limits.minStakeIdr))&&Number(limits.minStakeIdr)>0?Number(limits.minStakeIdr):bettingLimits.minStakeIdr,
      maxStakeIdr:Number.isSafeInteger(Number(limits.maxStakeIdr))&&Number(limits.maxStakeIdr)>0?Number(limits.maxStakeIdr):bettingLimits.maxStakeIdr,
      maxPayoutIdr:Number.isSafeInteger(Number(limits.maxPayoutIdr))&&Number(limits.maxPayoutIdr)>0?Number(limits.maxPayoutIdr):bettingLimits.maxPayoutIdr
    };
    stakeInput.min=String(bettingLimits.minStakeIdr);
    stakeInput.max=String(bettingLimits.maxStakeIdr);
    if(Number(stakeInput.value)<bettingLimits.minStakeIdr)stakeInput.value=String(bettingLimits.minStakeIdr);
    if(betLimitsNote)betLimitsNote.textContent=`Min ${money(bettingLimits.minStakeIdr)} · Maks stake ${money(bettingLimits.maxStakeIdr)} · Maks payout ${money(bettingLimits.maxPayoutIdr)}`;
    betAcceptanceEnabled=snapshot.betAcceptanceEnabled===true;
    betAcceptanceReasons=Array.isArray(snapshot.betAcceptanceReasons)?snapshot.betAcceptanceReasons:[];
    const events=Array.isArray(snapshot.events)?snapshot.events:[];
    root.replaceChildren();
    if(events.length)events.forEach(event=>root.append(renderEvent(event)));
    else root.append(el("div","empty","Belum ada pertandingan dengan data odds pada siklus ini."));
    countEl.textContent=events.length.toLocaleString("id-ID");
    updatedEl.textContent=snapshot.fetchedAt?new Date(snapshot.fetchedAt).toLocaleString("id-ID"):"—";
    const complete=snapshot.complete===true
      && snapshot.quotaLimited!==true
      && snapshot.budgetLimited!==true
      && (!Array.isArray(snapshot.errors)||snapshot.errors.length===0);
    const pendingDates=Array.isArray(snapshot.pendingMarketDates)?snapshot.pendingMarketDates.length:0;
    const horizonComplete=snapshot.horizonComplete!==false;
    setStatus(complete?(horizonComplete?"ready":"loading"): "error",
      complete?(horizonComplete?"Feed tersinkron":"Melengkapi cakupan event"): "Feed belum lengkap");
    notice.textContent=complete
      ?(!horizonComplete
        ?`Ada ${events.length.toLocaleString("id-ID")} event dengan odds. Cakupan tanggal berikutnya masih diisi (${pendingDates} tanggal belum tersedia); daftar akan bertambah setelah feed tanggal tersebut berhasil diambil.`
        :betAcceptanceEnabled
          ?"Feed Trial Sportradar tersinkron. Setiap tiket divalidasi ulang terhadap event, market, bookmaker, outcome dan odds provider; settlement dilakukan oleh mesin internal GASTERUS."
          :"Odds tersedia. Penerimaan taruhan menunggu seluruh pemeriksaan keamanan dan risiko.")
      :snapshot.quotaLimited
        ?"Feed belum lengkap karena batas kuota Sportradar. Snapshot parsial tidak dipublikasikan."
        :snapshot.budgetLimited
          ?"Feed belum lengkap karena anggaran request siklus tercapai. Snapshot parsial tidak dipublikasikan."
          :"Feed belum lengkap. Snapshot parsial tidak dianggap tersinkron dan taruhan tetap dinonaktifkan.";
    if(!betAcceptanceEnabled&&Array.isArray(snapshot.betAcceptanceReasons)&&snapshot.betAcceptanceReasons.length){
      notice.textContent+=` Alasan: ${snapshot.betAcceptanceReasons.map(readinessReasonText).join(" ")}`;
    }
    renderBetslip();
    betslipStatus.textContent=betAcceptanceEnabled
      ?"Server memvalidasi harga langsung ke Sportradar saat tiket dikirim; hasil dan pembayaran ditangani mesin settlement internal GASTERUS."
      :`Taruhan terkunci. ${betAcceptanceReasons.map(readinessReasonText).join(" ")}`;
  }catch(error){
    root.replaceChildren(el("div","empty",error.message));
    countEl.textContent="—";updatedEl.textContent="—";setStatus("error","Feed tidak tersedia");
    notice.textContent="Tidak ada data odds aktif. Sistem tidak menggunakan data contoh atau fallback.";
    betAcceptanceEnabled=false;renderBetslip();
    betslipStatus.textContent="Feed tidak tersedia. Penerimaan taruhan tetap dinonaktifkan.";
  }finally{refreshButton.disabled=false;}
}
stakeInput.addEventListener("input",renderBetslip);
submitBet.addEventListener("click",submitTicket);
refreshButton.addEventListener("click",load);
refreshTickets.addEventListener("click",loadTicketHistory);
renderBetslip();
load();
loadTicketHistory();
