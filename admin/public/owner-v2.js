'use strict';
(()=>{const $=s=>document.querySelector(s),app=$('#app'),title=$('#heading'),toast=$('#toast');let me=null,page='dashboard',rows=[],pageNo=0;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>'Rp '+Number(v||0).toLocaleString('id-ID');const dt=v=>v?new Date(v).toLocaleString('id-ID'):'—';
function notify(s){toast.textContent=s;toast.classList.add('show');setTimeout(()=>toast.classList.remove('show'),3500)}
const OWNER_API='/admin-api/owner';
async function api(path,opt={}) {
  const h={'content-type':'application/json',...(opt.headers||{})};
  if(opt.method&&opt.method!=='GET')h['x-csrf-token']=me?.csrfToken||'';
  let r;
  try{
    r=await fetch(OWNER_API+path,{
      credentials:'same-origin',
      cache:'no-store',
      ...opt,
      headers:h,
      signal:AbortSignal.timeout(12000)
    });
  }catch(error){
    if(error?.name==='TimeoutError'||error?.name==='AbortError')throw new Error('Server admin tidak merespons dalam 12 detik. Tekan Coba lagi.');
    throw error;
  }
  const j=await r.json().catch(()=>({}));
  if(!r.ok){
    const e=new Error(j?.error?.message||('Permintaan gagal (HTTP '+r.status+')'));
    e.status=r.status;e.code=j?.error?.code||null;e.path=path;throw e;
  }
  return j.data;
}
function errorPanel(e,kind='data'){
  const status=e?.status?('HTTP '+e.status):'Koneksi';
  const code=e?.code?(' · '+e.code):'';
  const endpoint=e?.path?('Endpoint: '+e.path):'Endpoint: /me';
  const heading=e?.status===401?'Sesi OWNER ditolak oleh server':e?.status===403?'Akses dashboard ditolak':'Dashboard gagal memuat data';
  const detail=[status+code,endpoint,e?.message||'Permintaan admin gagal.'].join(' — ');
  const action=e?.status===401?'<a class="btn" href="/admin/">Kembali ke login</a>':'<button class="btn" id="retry">Coba lagi</button>';
  app.innerHTML='<section class="panel"><h2>'+esc(heading)+'</h2><p class="muted">'+esc(detail)+'</p>'+action+'</section>';
  const retry=$('#retry');if(retry)retry.onclick=load;
  const state=$('#sessionStatus');if(state)state.textContent=e?.status===401?'● SESSION REJECTED':'● API ERROR';
}
function bootstrapFailure(e){errorPanel(e,'session')}
function shell(html){app.innerHTML=html;document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page===page))}
function fail(e){errorPanel(e,'data')}
const readinessLabels={
  PROVIDER_PRICE_REVALIDATION_DISABLED:'Validasi ulang harga provider belum aktif',
  PROVIDER_API_KEY_MISSING:'API key Sportradar untuk validasi harga belum tersedia',
  BET_ACCEPTANCE_DISABLED:'Penerimaan taruhan sengaja masih dinonaktifkan',
  ODDS_WORKER_DISABLED:'Worker odds Sportradar belum aktif',
  SETTLEMENT_ENGINE_DISABLED:'Mesin settlement belum diaktifkan',
  SPORTRADAR_ACCESS_LEVEL_UNSUPPORTED:'Access level Odds Comparison tidak valid',
  QUOTA_BASELINE_UNCONFIRMED:'Baseline kuota Odds Comparison belum dikonfirmasi',
  SOCCER_RESULTS_WORKER_DISABLED:'Worker hasil Soccer v4 belum aktif',
  SOCCER_ACCESS_LEVEL_UNSUPPORTED:'Access level Soccer v4 tidak valid',
  SOCCER_QUOTA_BASELINE_UNCONFIRMED:'Baseline kuota Soccer v4 belum dikonfirmasi',
  SOCCER_RESULT_DEMAND_UNAVAILABLE:'Kebutuhan polling hasil pertandingan tidak dapat dihitung',
  SOCCER_QUOTA_BUDGET_INSUFFICIENT:'Anggaran kuota Soccer v4 tidak mencukupi',
  SOCCER_LIVE_QUOTA_BUDGET_INSUFFICIENT:'Sisa kuota Soccer v4 live tidak mencukupi',
  SOCCER_LIVE_QUOTA_USAGE_UNAVAILABLE:'Penggunaan kuota Soccer v4 live tidak dapat dibaca',
  SOCCER_LIVE_QUOTA_CONFIG_INVALID:'Konfigurasi kuota Soccer v4 tidak valid',
  ODDS_COMPARISON_QUOTA_BUDGET_INSUFFICIENT:'Anggaran kuota Odds Comparison tidak mencukupi',
  ODDS_COMPARISON_LIVE_WORKER_BUDGET_INSUFFICIENT:'Sisa kuota Odds Comparison untuk worker tidak mencukupi',
  PROVIDER_REVALIDATION_QUOTA_BUDGET_INSUFFICIENT:'Anggaran kuota validasi ulang harga tidak mencukupi',
  PROVIDER_REVALIDATION_LIVE_BUDGET_EXHAUSTED:'Kuota live validasi ulang harga habis',
  SPORTRADAR_LIVE_QUOTA_USAGE_UNAVAILABLE:'Penggunaan kuota Odds Comparison live tidak dapat dibaca',
  SPORTRADAR_LIVE_QUOTA_CONFIG_INVALID:'Konfigurasi kuota Odds Comparison tidak valid',
  PROVIDER_TIMESTAMP_MAX_AGE_NOT_CONFIGURED:'Batas umur odds belum dikonfigurasi',
  SINGLE_BET_LIMITS_NOT_CONFIGURED:'Batas taruhan tunggal belum dikonfigurasi',
  PARLAY_BET_LIMITS_NOT_CONFIGURED:'Batas taruhan parlay belum dikonfigurasi',
  RISK_RESERVE_BELOW_MAX_SINGLE_TICKET_PROFIT:'Saldo cadangan risiko di bawah kebutuhan maksimum payout',
  RISK_RESERVE_ACCOUNT_UNAVAILABLE:'Akun cadangan risiko tidak dapat dibaca',
  NO_VERIFIED_MARKET_MAPPINGS:'Belum ada mapping market terverifikasi',
  SPORTSBOOK_MARKET_MAPPING_INCOMPLETE:'Mapping market terverifikasi belum lengkap (butuh 3)',
  MARKET_MAPPING_SCHEMA_UNAVAILABLE:'Data mapping market tidak dapat dibaca',
  SPORTSBOOK_FEED_STATUS_INVALID:'Status feed Sportradar tidak valid atau belum tersedia',
  SPORTSBOOK_SNAPSHOT_INVALID:'Snapshot sportsbook tidak valid atau belum tersedia',
  SOCCER_RESULTS_STATUS_INVALID:'Status worker hasil Soccer v4 tidak valid atau belum tersedia',
  SPORTSBOOK_SETTLEMENT_STATUS_INVALID:'Status worker settlement tidak valid atau belum tersedia',
  SPORTSBOOK_FEED_STATE_UNAVAILABLE:'Status operasional feed/worker tidak dapat dibaca',
  SPORTSBOOK_FEED_NOT_HEALTHY:'Feed Sportradar belum sehat atau terkena pembatasan kuota',
  SPORTSBOOK_SNAPSHOT_INCOMPLETE:'Snapshot pertandingan/odds belum lengkap',
  SOCCER_RESULTS_WORKER_UNHEALTHY:'Worker hasil Soccer v4 melaporkan kondisi tidak sehat',
  SOCCER_RESULTS_HEARTBEAT_STALE:'Heartbeat worker hasil Soccer v4 kedaluwarsa',
  SETTLEMENT_WORKER_UNHEALTHY:'Worker settlement tidak sehat',
  SETTLEMENT_HEARTBEAT_STALE:'Heartbeat worker settlement kedaluwarsa'
};
function readinessPanel(r){
  if(r?.error){
    const e=r.error;
    return '<section class="panel"><h2>Sportsbook Readiness</h2><p class="muted">Pemeriksaan belum dapat dibaca melalui sesi OWNER. '+esc((e.status?'HTTP '+e.status+' · ':'')+(e.code?e.code+' · ':'')+e.message)+'</p><button class="btn" id="retryReadiness">Coba baca ulang</button></section>';
  }
  const enabled=r?.enabled===true,reasons=Array.isArray(r?.reasons)?r.reasons:[];
  const balance=Number.isSafeInteger(r?.riskReserveBalance)?r.riskReserveBalance:null;
  const required=Number.isSafeInteger(r?.requiredRiskReserveBalance)?r.requiredRiskReserveBalance:null;
  const gap=balance!==null&&required!==null?Math.max(0,required-balance):null;
  const quota=r?.soccerQuota||{};
  const quotaRemaining=quota.remaining!==null&&quota.remaining!==undefined&&Number.isFinite(Number(quota.remaining))?Number(quota.remaining):null;
  const quotaRequired=quota.requiredCalls!==null&&quota.requiredCalls!==undefined&&Number.isFinite(Number(quota.requiredCalls))?Number(quota.requiredCalls):null;
  const limits=r?.bettingLimits||{};
  const rows=[
    ['Cadangan risiko aktual',balance===null?'Tidak tersedia':money(balance)],
    ['Cadangan risiko minimum',required===null?'Tidak tersedia':money(required)],
    ['Kekurangan cadangan',gap===null?'Belum dapat dihitung':money(gap)],
    ['Mapping market terverifikasi',String(r?.verifiedMappingCount??0)+' / '+String(r?.requiredMappingCount??3)],
    ['Sisa kuota Soccer v4',quotaRemaining===null?'Tidak tersedia':quotaRemaining.toLocaleString('id-ID')],
    ['Kebutuhan kuota Soccer v4',quotaRequired===null?'Tidak tersedia':quotaRequired.toLocaleString('id-ID')],
    ['Heartbeat hasil Soccer v4',r?.soccerHeartbeatAt?dt(r.soccerHeartbeatAt):'Tidak tersedia'],
    ['Heartbeat settlement',r?.settlementHeartbeatAt?dt(r.settlementHeartbeatAt):'Tidak tersedia']
  ];
  const reasonHtml=reasons.length?'<ul class="muted">'+reasons.map(code=>'<li>'+esc(readinessLabels[code]||code.replaceAll('_',' ').toLowerCase())+'</li>').join('')+'</ul>':'<p class="muted">Seluruh pemeriksaan readiness yang tercatat telah lulus.</p>';
  const limitHtml='<div class="member-detail"><div><small>Taruhan tunggal · maksimum payout</small><b>'+esc(limits.single?.maxPayoutIdr==null?'Belum dikonfigurasi':money(limits.single.maxPayoutIdr))+'</b></div><div><small>Parlay · maksimum payout</small><b>'+esc(limits.parlay?.maxPayoutIdr==null?'Belum dikonfigurasi':money(limits.parlay.maxPayoutIdr))+'</b></div></div>';
  return '<section class="panel"><div class="toolbar"><h2>Sportsbook Readiness</h2><strong class="pill '+(enabled?'APPROVED':'PENDING')+'">'+(enabled?'SIAP':'TERKUNCI')+'</strong></div><p class="muted">Pemeriksaan read-only dari backend. Panel ini tidak mengubah saldo, kuota, atau status penerimaan taruhan.</p><div class="member-detail">'+rows.map(([a,b])=>'<div><small>'+esc(a)+'</small><b>'+esc(b)+'</b></div>').join('')+'</div>'+limitHtml+'<h3>Alasan / pemeriksaan yang belum lulus</h3>'+reasonHtml+'<button class="btn" id="retryReadiness">↻ Periksa ulang</button></section>';
}
async function loadDashboard(){
  const [s,d]=await Promise.all([api('/backoffice-summary'),api('/dashboard')]);
  const readiness=await api('/sportsbook/v2/readiness').then(data=>({data})).catch(error=>({error}));
  const readinessHtml=readinessPanel(readiness.data?readiness.data:{error:readiness.error});
  shell('<div class="grid">'+[['TOTAL MEMBER',s.members],['DEPOSIT HARI INI',money(s.depositsToday)],['WITHDRAW HARI INI',money(s.withdrawsToday)],['TRANSAKSI PENDING',s.pendingWallet]].map(([a,b])=>'<article class="metric"><small>'+a+'</small><strong>'+esc(b??0)+'</strong></article>').join('')+'</div><section class="panel"><h2>Ringkasan operasional</h2><p class="muted">Saldo, transaksi, dan ledger tetap dikelola oleh backend resmi GASTERUS.</p><div class="member-detail"><div><small>Ledger</small><b>'+(d.ledgerBalanced?'BALANCED':'PERLU PEMERIKSAAN')+'</b></div><div><small>Approval tertunda</small><b>'+esc(d.pendingApprovals??0)+'</b></div></div></section>'+readinessHtml);
  const retry=$('#retryReadiness');if(retry)retry.onclick=load;
}
async function loadWallet(){const type=page==='deposits'?'DEPOSIT':page==='withdrawals'?'WITHDRAW':'';const q=$('#q')?.value||'',status=$('#status')?.value||'';const p=new URLSearchParams({limit:'51',offset:String(pageNo*50)});if(type)p.set('type',type);if(q)p.set('q',q);if(status)p.set('status',status);const result=await api('/wallet-requests?'+p);rows=result.slice(0,50);const heading=page==='deposits'?'Deposit':page==='withdrawals'?'Withdrawal':'Riwayat Transaksi';shell('<section class="panel"><h2>'+heading+'</h2><div class="toolbar"><input id="q" placeholder="Cari username / ID transaksi" value="'+esc(q)+'"><select id="status"><option value="">Semua status</option>'+['PENDING','APPROVED','REJECTED','FAILED','PROCESSING'].map(x=>'<option '+(status===x?'selected':'')+'>'+x+'</option>').join('')+'</select><button class="btn" id="search">Terapkan</button></div><div class="tablewrap"><table><thead><tr><th>WAKTU</th><th>USERNAME</th><th>JENIS</th><th>NOMINAL</th><th>STATUS</th><th>AKSI</th></tr></thead><tbody>'+ (rows.map((r,i)=>'<tr><td>'+esc(dt(r.createdAt||r.created_at))+'</td><td>'+esc(r.username)+'</td><td>'+esc(r.requestType)+'</td><td>'+esc(money(r.amount))+'</td><td><span class="pill '+esc(r.status)+'">'+esc(r.status)+'</span></td><td><div class="actions"><button class="btn" data-detail="'+i+'">Detail</button>'+(page==='transactions'?'':(r.status==='PENDING'?'<button class="btn primary" data-approve="'+i+'">'+(r.requestType==='WITHDRAW'?'Otorisasi':'Setujui')+'</button><button class="btn danger" data-reject="'+i+'">Tolak</button>':(r.requestType==='WITHDRAW'&&r.status==='PROCESSING'?'<button class="btn primary" data-paid="'+i+'">Konfirmasi Transfer</button><button class="btn danger" data-failed="'+i+'">Payout Gagal</button>':'')))+'</div></td></tr>').join('')||'<tr><td colspan="6" class="empty">Tidak ada transaksi.</td></tr>')+'</tbody></table></div></section>');$('#search').onclick=()=>loadWallet();app.querySelectorAll('[data-detail]').forEach(b=>b.onclick=()=>detailWallet(rows[+b.dataset.detail]));app.querySelectorAll('[data-approve]').forEach(b=>b.onclick=()=>review(rows[+b.dataset.approve],'APPROVED'));app.querySelectorAll('[data-reject]').forEach(b=>b.onclick=()=>review(rows[+b.dataset.reject],'REJECTED'));app.querySelectorAll('[data-paid]').forEach(b=>b.onclick=()=>payout(rows[+b.dataset.paid],'PAID'));app.querySelectorAll('[data-failed]').forEach(b=>b.onclick=()=>payout(rows[+b.dataset.failed],'FAILED'))}
async function payout(r,decision){const reference=decision==='PAID'?prompt('Masukkan reference transfer payout (wajib):'):'';const reason=decision==='FAILED'?prompt('Alasan payout gagal (wajib):'):'';if(decision==='PAID'&&(!reference||reference.trim().length<4))return;if(decision==='FAILED'&&(!reason||reason.trim().length<4))return;if(!confirm((decision==='PAID'?'Konfirmasi transfer selesai':'Tandai payout gagal dan kembalikan dana')+' untuk '+r.username+'?'))return;await api('/wallet-requests/'+encodeURIComponent(r.id)+'/payout',{method:'POST',body:JSON.stringify({decision,reference,reason})});notify(decision==='PAID'?'Payout berhasil dikonfirmasi':'Payout gagal; dana dikembalikan');await loadWallet()}
function detailWallet(r){alert(['ID: '+r.id,'Username: '+r.username,'Jenis: '+r.requestType,'Nominal: '+money(r.amount),'Status: '+r.status,'Waktu: '+dt(r.createdAt||r.created_at)].join('\n'))}
async function review(r,decision){let body={decision};if(decision==='REJECTED'){body.reason=prompt('Alasan penolakan:')||'';if(body.reason.trim().length<3)return}if(!confirm((decision==='APPROVED'?'Setujui':'Tolak')+' transaksi '+money(r.amount)+' milik '+r.username+'?'))return;await api('/wallet-requests/'+encodeURIComponent(r.id)+'/review',{method:'POST',body:JSON.stringify(body)});notify('Transaksi berhasil diproses');await loadWallet()}
async function loadMembers(){const q=$('#q')?.value||'';const result=await api('/members?limit=50&membersOnly=1&q='+encodeURIComponent(q));rows=result; shell('<section class="panel"><h2>Member</h2><div class="toolbar"><input id="q" placeholder="Cari username / email" value="'+esc(q)+'"><button class="btn" id="search">Cari</button></div><div class="tablewrap"><table><thead><tr><th>USERNAME</th><th>EMAIL</th><th>STATUS</th><th>SALDO</th><th>AKSI</th></tr></thead><tbody>'+(rows.map((r,i)=>'<tr><td>'+esc(r.username)+'</td><td>'+esc(r.email)+'</td><td>'+esc(r.status)+'</td><td>'+esc(money(r.balance))+'</td><td><button class="btn" data-member="'+i+'">Detail / Reset Password</button></td></tr>').join('')||'<tr><td colspan="5" class="empty">Member tidak ditemukan.</td></tr>')+'</tbody></table></div></section>');$('#search').onclick=loadMembers;app.querySelectorAll('[data-member]').forEach(b=>b.onclick=()=>memberDetail(rows[+b.dataset.member]))}
async function memberDetail(r){const d=await api('/members/'+encodeURIComponent(r.id));shell('<section class="panel"><div class="toolbar"><button class="btn" id="back">Kembali ke Member</button><button class="btn danger" id="reset">Reset Password</button></div><h2>'+esc(d.username)+'</h2><div class="grid"><article class="metric"><small>STATUS</small><strong>'+esc(d.status)+'</strong></article><article class="metric"><small>SALDO</small><strong>'+esc(money(d.balance))+'</strong></article><article class="metric"><small>EMAIL</small><strong>'+esc(d.email||'—')+'</strong></article><article class="metric"><small>TELEPON</small><strong>'+esc(d.phone||'—')+'</strong></article></div><h3>Informasi akun</h3><p>Email: '+esc(d.email||'—')+'<br>Telepon: '+esc(d.phone||'—')+'<br>Bank: '+esc(d.bankName||'—')+'<br>Nama rekening: '+esc(d.accountName||'—')+'<br>Nomor rekening: '+esc(d.accountNumber||'—')+'<br>Terdaftar: '+esc(dt(d.createdAt))+'</p><h3>Ringkasan transaksi wallet</h3><div class="tablewrap"><table><thead><tr><th>JENIS</th><th>STATUS</th><th>JUMLAH</th><th>TOTAL</th></tr></thead><tbody>'+(d.walletSummary||[]).map(x=>'<tr><td>'+esc(x.requestType)+'</td><td>'+esc(x.status)+'</td><td>'+esc(x.count)+'</td><td>'+esc(money(x.amount))+'</td></tr>').join('')+'</tbody></table></div></section>');$('#back').onclick=loadMembers;$('#reset').onclick=async()=>{if(!confirm('Reset password untuk '+d.username+'? Seluruh sesi member akan dicabut.'))return;const password=prompt('Masukkan password baru (10–128 karakter):');if(password===null||!password)return;if(password.length<10||password.length>128){notify('Password harus 10–128 karakter');return}try{await api('/members/'+encodeURIComponent(r.id)+'/reset-password',{method:'POST',body:JSON.stringify({password})});notify('Password member berhasil direset')}catch(e){notify(e.message)}}}
async function loadReferrals(){const result=await api('/referrals?limit=500');shell('<section class="panel"><h2>Referral / Downline</h2><div class="tablewrap"><table><thead><tr><th>REFERRER</th><th>DOWNLINE</th><th>KODE</th><th>STATUS</th><th>TERDAFTAR</th></tr></thead><tbody>'+(result.map(r=>'<tr><td>'+esc(r.referrerUsername)+'</td><td>'+esc(r.referredUsername)+'</td><td>'+esc(r.inviteCode)+'</td><td>'+esc(r.status)+'</td><td>'+esc(dt(r.createdAt))+'</td></tr>').join('')||'<tr><td colspan="5" class="empty">Belum ada data referral.</td></tr>')+'</tbody></table></div></section>')}
async function load(){title.textContent=({dashboard:'Dashboard',deposits:'Deposit',withdrawals:'Withdrawal',transactions:'Riwayat Transaksi',members:'Member',referrals:'Referral'})[page];const state=$('#sessionStatus');if(state)state.textContent='● OWNER SESSION VERIFIED · MEMUAT DATA';try{if(page==='dashboard')await loadDashboard();else if(['deposits','withdrawals','transactions'].includes(page))await loadWallet();else if(page==='members')await loadMembers();else if(page==='referrals')await loadReferrals();const current=$('#sessionStatus');if(current)current.textContent='● OWNER SESSION ACTIVE'}catch(e){fail(e)}}
document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>{page=b.dataset.page;pageNo=0;load()});$('#refresh').onclick=load;$('#logout').onclick=async()=>{try{await api('/logout',{method:'POST',body:'{}'})}catch(e){notify(e.message)}finally{location.assign('/admin/')}};api('/me').then(x=>{if(!x?.user?.roles?.includes('OWNER')||!x?.csrfToken){const e=new Error('Sesi OWNER tidak valid. Server tidak mengonfirmasi role OWNER atau token CSRF.');e.status=401;e.code='OWNER_SESSION_INVALID';e.path='/me';throw e}me=x;$('#ownerName').textContent=x.user.username;const status=$('#sessionStatus');if(status)status.textContent='● OWNER SESSION VERIFIED';load()}).catch(bootstrapFailure);
})();