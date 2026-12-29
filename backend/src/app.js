import { createServer } from 'node:http';
import { wrapGzip } from './gzip-response.js';
import { config } from './config.js';
import { shouldBlockNonMoneyModeRequest } from './non-money-mode.js';
import { isSettlementWorkerRequired } from './non-money-mode.js';
import { isWorkerHeartbeatFresh } from './worker-health.js';
import { treeMemory } from './memory-guard.js';
import { connectRedis, checkRedis, redis } from './redis.js';
import { checkDatabase, query, tx, probeDatabaseRuntime } from './db.js';
import { AppError, assert } from './errors.js';
import { body, clientIp, fail, json, ok, securityHeaders } from './http.js';
import { acceptRules, authenticateApiKey, changeOwnerPassword, clearSessionCookie, loginMember, loginOwner, logout, registerMember, requireCsrf, requirePermission, session, sessionCookie, userById } from './auth.js';
import { createWalletRequest, listMemberRequests, numberHistory, numberHistoryMarkets, referralOverview } from './member.js';
import { bettingConfig, betReceipt, cancelBet, createBet, gameEvAudit, getAnyBet, getMemberBet, listAllBets, listBettingMarkets, listMemberBets, lotteryExposureSnapshot, quoteBet, submitDraft, updateBettingConfig, updateLotteryGameConfig, updateSelectionLimit, walletLedger } from './betting.js';
import { allWalletRequests, assignRole, auditList, confirmWithdrawalPayout, dashboard, decideApproval, listApprovals, listMembers, referrals, requestSettlement, requestWalletReversal, reviewWallet } from './owner.js';
import { listMarkets, memberLotteryResultDetails } from './markets.js';
import { verifyLedger } from './ledger.js';
import { logger } from './logger.js';
import { appendMarketHistory } from './member.js';
import { runTotoCollector, totoCollectorStatus } from './toto-collector.js';
import { memberMarketVisible, MEMBER_HIDDEN_TOTO_MARKETS } from './toto-member-catalog.js';
import { listMemberNotifications, markMemberNotificationRead, markAllMemberNotificationsRead, memberGamingHistory } from './notifications.js';
import { backofficeSummary, deleteBanner, deletePromotion, getMemberDetail, listBanners, listPaymentMethods, listPromotions, listSettings, publicDepositConfig, publicSiteConfig, resetMemberPassword, revokeMemberSessions, saveSetting, setMemberStatus, setPaymentMethodActive, updateMember, upsertBanner, upsertPaymentMethod, upsertPromotion } from './backoffice.js';
import { adminUpdateResponsiblePlay, createMemberSupportCase, createReconciliation, getPlayer360, getResponsiblePlay, listCompliance, listMemberSupportCases, listReconciliations, listRiskAlerts, listSecurityEvents, listSupportCases, operationsSummary, reportCenter, resolveRiskAlert, reviewKyc, runRiskScan, updateMemberResponsiblePlay, updateSupportCase } from './operations.js';
import { ingestProviderEvent, moneyIntegritySummary } from './money.js';
import { createQrisDeposit, handleQrisNotify, qrisOrderStatus, rawBody } from './qris.js';
import { createRegistrationCaptcha, registrationAccountNumberAvailability, registrationEmailAvailability, registrationUsernameAvailability, verifyRegistrationCaptcha } from './registration.js';
import { totoMarketsHealth, totoMarketsDetail, simpleHealth } from './health-check.js';
import { requestMemberPasswordReset, resetMemberPasswordByToken } from './password-reset.js';
import { casinoProviders, casinoGames, casinoPassthrough, casinoRapidApiStatus, diagnoseCasinoUpstream, launchCasinoGame } from './casino-rapidapi.js';
import { processBetnexCallback, recordBetnexCallbackLog } from './casino-wallet.js';
import { createOriginalSlotSpin } from './casino/original-slot-engine.js';
import { createOriginalDemoRound, createOriginalDemoSlotRound, getOriginalDemoSlotStatus } from './casino/original-demo-service.js';
import { createOriginalPlinkoDrop } from './casino/original-plinko-engine.js';
import { createOriginalFishingShot } from './casino/original-fishing-engine.js';
import { createOriginalCrashDemoRound } from './casino/original-crash-service.js';
import { createOriginalBaccaratRound } from './casino/original-baccarat-engine.js';
import { createOriginalRouletteSpin } from './casino/original-roulette-engine.js';
import { listMemberSportsbookTickets } from './sportsbook-next/betting-service.js';
import { issueSportsbookWsTicket } from './sportsbook-next/ws-ticket.js';
import { readInternalSportsbookLiveSnapshot } from './sportsbook-next/live-snapshot-service.js';
import {
  readInternalSportsbookSnapshot, getInternalSportsbookReadiness, listInternalSportsbookFixtures,
  combineInternalSportsbookReadiness, createInternalSportsbookMarket,
  createInternalSportsbookTicket, clearInternalBetstop
} from './sportsbook-next/internal-market-service.js';
import { applyFixtureScopedBettable } from './sportsbook-next/market-coverage.js';
import { listSportsbookResultCorrectionReviews, acknowledgeSportsbookResultCorrection, reverseSportsbookSettlement, ownerVoidRefundPostponedSportsbookTicket } from './sportsbook-next/settlement-service.js';
import { isSupabaseMemberHistoryReadsEnabled, listSupabaseMemberHistory, startSupabaseMemberHistorySyncWorker } from './supabase-member-history.js';

const startedAt=Date.now();const metrics={requests:0,errors:0,rateLimited:0,latencyTotal:0};
const route=(method,pattern,handler,options={})=>({method,pattern,handler,...options});
const routes=[];
const add=(method,pattern,handler,options)=>routes.push(route(method,pattern,handler,options));
const asInt=(v,fallback,min=0,max=1000)=>{const n=Number(v);return Number.isInteger(n)&&n>=min&&n<=max?n:fallback};
function internal(request,channel){
  const expected=channel==='member'?config.memberProxySecret:channel==='admin'?config.adminProxySecret:config.opsInternalSecret;
  const header=request.headers?.['x-internal-proxy-secret'];
  const headerValue=Array.isArray(header)?header[0]:header;
  const secretMatch=headerValue===expected;
  // TEMP: staging diagnostic metadata only; never log either secret value.
  if(channel==='admin'&&!secretMatch){
    logger.warn('OWNER internal proxy authentication rejected',{
      method:String(request.method||'GET'),
      request_path:String(request.url||'').split('?')[0].slice(0,200),
      has_header:typeof headerValue==='string'&&headerValue.length>0,
      header_len:typeof headerValue==='string'?headerValue.length:0,
      expected_len:typeof expected==='string'?expected.length:0,
      secret_match:secretMatch
    });
  }
  assert(secretMatch,404,'Not found','NOT_FOUND');
}
async function rateLimit(request,key,limit,windowSec){const ip=clientIp(request);const redisKey=`rate:${key}:${ip}`;const count=await redis.incr(redisKey);if(count===1)await redis.expire(redisKey,windowSec);if(count>limit){metrics.rateLimited++;throw new AppError(429,'Terlalu banyak permintaan. Coba kembali beberapa saat lagi.','RATE_LIMITED');}}
async function memberSession(request){internal(request,'member');return session(request,'MEMBER');}
async function optionalMemberSession(request){internal(request,'member');try{return await session(request,'MEMBER');}catch{return null;}}
async function ownerSession(request,permission){internal(request,'admin');const s=await session(request,'OWNER');const {rows}=await query(`SELECT username,status,EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role_code='OWNER') AS is_owner FROM users WHERE id=$1`,[s.userId]);assert(rows[0]?.status==='ACTIVE'&&rows[0]?.is_owner,403,'Akses khusus OWNER tidak tersedia.','OWNER_REQUIRED');s.roles=['OWNER'];if(permission)requirePermission(s,permission);return s;}

const PUBLIC_SPORTSBOOK_SNAPSHOT_CACHE_KEY="sportsbook:public:v2:snapshot:v1";
async function getCachedSportsbookReadinessWithSnapshot(){
  try{
    const cached=await redis.get(PUBLIC_SPORTSBOOK_SNAPSHOT_CACHE_KEY);
    if(cached){
      const parsed=JSON.parse(cached);
      if(parsed&&parsed.snapshot&&parsed.readiness)return parsed;
    }
  }catch{}
  const result=await getSportsbookReadinessWithSnapshot();
  try{await redis.set(PUBLIC_SPORTSBOOK_SNAPSHOT_CACHE_KEY,JSON.stringify(result),{EX:5});}catch{}
  return result;
}
async function getSportsbookReadinessWithSnapshot({ snapshotOptional = false } = {}) {
  const [snapshotResult, baseReadiness] = await Promise.all([
    readInternalSportsbookSnapshot({publicOnly:true})
      .then(snapshot => ({ snapshot }))
      .catch(error => ({ error })),
    getInternalSportsbookReadiness({ redis })
  ]);
  if (snapshotResult.error && !snapshotOptional) throw snapshotResult.error;
  const snapshot = snapshotResult.snapshot || null;
  const readiness = combineInternalSportsbookReadiness(baseReadiness, snapshot);
  const safeSnapshot = snapshot ? {
    ...snapshot,
    events: applyFixtureScopedBettable(snapshot.events,{globalReady:readiness.enabled})
  } : null;
  return { snapshot:safeSnapshot, snapshotError:snapshotResult.error || null, readiness };
}


// ============================================================================
// PHASE 1 CRITICAL: Health Check Endpoints for Toto Markets
// ============================================================================
add('GET',new RegExp('^/api/health/toto-markets$'),totoMarketsHealth);
add('GET',new RegExp('^/api/health/toto-markets/detail$'),totoMarketsDetail);
add('GET',new RegExp('^/api/health/simple$'),simpleHealth);
add('GET',/^\/healthz$/,async({res})=>{const workerRequired=isSettlementWorkerRequired(config.nonMoneyMode);let healthy=!workerRequired;if(workerRequired){try{const raw=await redis.get(config.workerHeartbeatKey);healthy=isWorkerHeartbeatFresh(raw,{staleAfterSeconds:Math.max(config.workerHeartbeatMaxAgeSeconds*2,120)});}catch{healthy=false;}}ok(res,{status:healthy?'ok':'degraded',settlementWorkerRequired:workerRequired},healthy?200:503);});

add('POST',/^\/api\/sportsbook\/ws-ticket$/,async({req,res})=>{
  await body(req);
  const member=await session(req,'MEMBER');
  requireCsrf(req,member);
  await rateLimit(req,'sportsbook-ws-ticket',10,60);
  ok(res,await issueSportsbookWsTicket(member),201);
});

add('GET',/^\/api\/public\/sportsbook\/v2\/events$/,async({req,res})=>{
  await rateLimit(req,'sportsbook-v2-public-feed',60,60);
  const {snapshot,readiness}=await getCachedSportsbookReadinessWithSnapshot();
  ok(res,{...snapshot,betAcceptanceEnabled:readiness.enabled,betAcceptanceReasons:readiness.reasons,bettingLimits:readiness.bettingLimits});
});
add('GET',/^\/api\/public\/sportsbook\/v2\/live$/,async({req,res})=>{
  await rateLimit(req,'sportsbook-v2-public-live',60,60);
  ok(res,await readInternalSportsbookLiveSnapshot());
});
add('GET',/^\/api\/member\/sportsbook\/v2\/events$/,async({req,res})=>{
  await memberSession(req);
  await rateLimit(req,'sportsbook-v2-feed',120,60);
  const {snapshot,readiness}=await getSportsbookReadinessWithSnapshot();
  const feedDegraded=readiness.reasons.includes('SOCCER_FIXTURE_FEED_UNHEALTHY');
  ok(res,{...snapshot,feedDegraded,feedWarning:feedDegraded?'Pembaruan fixture Soccer v4 sedang terdegradasi.':null,
    providerError:feedDegraded?'SOCCER_V4_FIXTURE_FEED_UNHEALTHY':null,
    betAcceptanceEnabled:readiness.enabled,betAcceptanceReasons:readiness.reasons,bettingLimits:readiness.bettingLimits});
});
add('GET',/^\/api\/member\/sportsbook\/v2\/eligibility$/,async({req,res})=>{
  await memberSession(req);
  const {readiness,snapshotError}=await getSportsbookReadinessWithSnapshot({snapshotOptional:true});
  ok(res,{
    eligible:readiness.enabled,canBet:readiness.enabled,
    reasons:readiness.reasons,bettingLimits:readiness.bettingLimits,
    riskReserveBalance:readiness.riskReserveBalance,
    requiredRiskReserveBalance:readiness.requiredRiskReserveBalance,
    feedSnapshotAvailable:!snapshotError,feedSnapshotError:snapshotError?.code||null
  });
});
add('GET',/^\/api\/owner\/sportsbook\/v2\/readiness$/,async({req,res})=>{
  await ownerSession(req);
  const {readiness,snapshotError}=await getSportsbookReadinessWithSnapshot({snapshotOptional:true});
  ok(res,{...readiness,feedSnapshotAvailable:!snapshotError,feedSnapshotError:snapshotError?.code||null});
});
add('GET',/^\/api\/owner\/sportsbook\/v2\/fixtures$/,async({req,res,url})=>{
  await ownerSession(req);
  ok(res,await listInternalSportsbookFixtures({
    limit:asInt(url.searchParams.get('limit'),100,1,200)
  }));
});
add('GET',/^\/api\/owner\/sportsbook\/v2\/events$/,async({req,res})=>{
  await ownerSession(req);
  ok(res,await readInternalSportsbookSnapshot());
});
add('GET',/^\/api\/owner\/sportsbook\/v2\/monitoring$/,async({req,res,url})=>{
  await ownerSession(req,'bets:read');
  const limit=asInt(url.searchParams.get('limit'),50,1,100);
  const [summary,marketLiability,tickets]=await Promise.all([
    query(`SELECT COUNT(*)::int AS total_tickets,
      COUNT(*) FILTER(WHERE status='OPEN')::int AS open_tickets,
      COALESCE(SUM(stake) FILTER(WHERE status='OPEN'),0)::text AS open_stake,
      COALESCE(SUM(GREATEST(potential_payout-stake,0)) FILTER(WHERE status='OPEN'),0)::text AS open_potential_profit
      FROM sportsbook_v2_tickets`),
    query(`SELECT COUNT(*) FILTER(WHERE status='ACTIVE')::int AS active_markets,
      COALESCE(SUM(max_liability),0)::text AS total_market_liability,
      COALESCE(MAX(max_liability),0)::text AS peak_market_liability
      FROM (
        SELECT m.id,m.status,COALESCE(MAX(x.gross_liability),0)::numeric AS max_liability
        FROM sportsbook_internal_markets m
        LEFT JOIN sportsbook_internal_exposure x ON x.market_id=m.id
        GROUP BY m.id,m.status
      ) exposure_summary
      WHERE status='ACTIVE' OR max_liability>0`),
    query(`SELECT t.id,t.invoice,u.username,t.stake::text AS stake,
      t.total_odds::text AS total_odds,t.potential_payout::text AS potential_payout,
      t.status,t.accepted_at,t.settled_at,
      COALESCE(jsonb_agg(jsonb_build_object(
        'event',concat_ws(' vs ',e.home_name,e.away_name),
        'market',m.market_code,'periodCode',m.period_code,
        'lineValue',m.line_value::text,'selection',s.selection_code,
        'acceptedOdds',l.accepted_odds::text
      ) ORDER BY l.leg_no) FILTER(WHERE l.id IS NOT NULL),'[]'::jsonb) AS legs
      FROM sportsbook_v2_tickets t
      JOIN users u ON u.id=t.member_id
      LEFT JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
      LEFT JOIN sportsbook_v2_events e ON e.provider_event_id=l.provider_event_id
      LEFT JOIN sportsbook_internal_markets m ON m.id=l.internal_market_id
      LEFT JOIN sportsbook_internal_selections s ON s.id=l.internal_selection_id
      GROUP BY t.id,u.username
      ORDER BY t.accepted_at DESC
      LIMIT $1`,[limit])
  ]);
  ok(res,{summary:summary.rows[0]||{},marketLiability:marketLiability.rows[0]||{},tickets:tickets.rows});
});
add('POST',/^\/api\/owner\/sportsbook\/v2\/internal-markets$/,async({req,res})=>{
  const owner=await ownerSession(req,'markets:write');
  requireCsrf(req,owner);
  await rateLimit(req,'sportsbook-internal-market-authoring',30,60);
  const payload=await body(req,32768);
  ok(res,await createInternalSportsbookMarket({actorId:owner.userId,input:payload}),201);
});
add('POST',/^\/api\/owner\/sportsbook\/v2\/betstops\/clear$/,async({req,res})=>{
  const owner=await ownerSession(req,'markets:write');
  requireCsrf(req,owner);
  const payload=await body(req,8192);
  ok(res,await clearInternalBetstop({eventId:payload.eventId,actorId:owner.userId,reason:payload.reason}));
});
add('GET',/^\/api\/owner\/sportsbook\/v2\/result-reviews$/,async({req,res,url})=>{
  await ownerSession(req);
  ok(res,await listSportsbookResultCorrectionReviews({
    limit:asInt(url.searchParams.get('limit'),50,1,200)
  }));
});
add('POST',/^\/api\/owner\/sportsbook\/v2\/result-reviews\/(?<id>[0-9a-f-]+)\/acknowledge$/,async({req,res,params,ip})=>{
  const s=await ownerSession(req);
  requireCsrf(req,s);
  await rateLimit(req,'sportsbook-result-review',10,60);
  const payload=await body(req);
  ok(res,await acknowledgeSportsbookResultCorrection({
    ticketId:params.id,actorId:s.userId,note:payload.note,evidenceReference:payload.evidenceReference
  }));
});
add('POST',/^\/api\/owner\/sportsbook\/v2\/result-reviews\/(?<id>[0-9a-f-]+)\/reverse$/,async({req,res,params})=>{
  const s=await ownerSession(req,'markets:write');
  requireCsrf(req,s);
  await rateLimit(req,'sportsbook-result-review',10,60);
  const payload=await body(req);
  ok(res,await reverseSportsbookSettlement({
    ticketId:params.id,actorId:s.userId,reason:payload.reason,
    evidenceReference:payload.evidenceReference,
    targetState:payload.targetState,
    confirmSettlementReversal:payload.confirmSettlementReversal
  }));
});
add('POST',/^\/api\/owner\/sportsbook\/v2\/result-reviews\/(?<id>[0-9a-f-]+)\/void-refund$/,async({req,res,params,ip})=>{
  const s=await ownerSession(req);
  requireCsrf(req,s);
  await rateLimit(req,'sportsbook-result-review',10,60);
  const payload=await body(req);
  ok(res,await ownerVoidRefundPostponedSportsbookTicket({
    ticketId:params.id,actorId:s.userId,reason:payload.reason,
    evidenceReference:payload.evidenceReference,
    confirmFullTicketVoid:payload.confirmFullTicketVoid
  }));
});
add('GET',/^\/api\/member\/sportsbook\/v2\/tickets$/,async({req,res,url})=>{
  const member=await memberSession(req);
  const limit=asInt(url.searchParams.get('limit'),20,1,100);
  const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
  if(isSupabaseMemberHistoryReadsEnabled()){
    const page=await listSupabaseMemberHistory('betting',member.userId,{limit,offset,sourceType:'SPORTSBOOK_V2'});
    ok(res,{tickets:page.items.map(row=>({
      id:row.source_id,invoice:row.ticket_reference,stake:row.stake_amount,
      total_odds:row.total_odds,potential_payout:row.potential_payout,
      actual_payout:row.actual_payout,status:row.status,accepted_at:row.accepted_at,
      settled_at:row.settled_at,legs:row.legs
    })),limit:page.limit,offset:page.offset,total:page.total});
    return;
  }
  ok(res,await listMemberSportsbookTickets(member.userId,{limit,offset}));
});
add('POST',/^\/api\/member\/sportsbook\/v2\/tickets$/,async({req,res,ip})=>{
  const member=await memberSession(req);
  requireCsrf(req,member);
  await rateLimit(req,'sportsbook-v2-bet',12,60);
  const payload=await body(req,65536);
  const {readiness}=await getSportsbookReadinessWithSnapshot({snapshotOptional:true});
  assert(readiness.enabled,503,
    "Sportsbook sedang ditutup karena salah satu pemeriksaan operasional belum terpenuhi.",
    "SPORTSBOOK_NOT_READY",{reasons:readiness.reasons});
  const result=await createInternalSportsbookTicket(member,payload,{redis,ip});
  ok(res,result,201);
});
add('GET',/^\/health$/,async({res})=>ok(res,{status:'ok',service:'core',uptimeSeconds:Math.floor((Date.now()-startedAt)/1000)}));
add('GET',/^\/ready$/,async({res})=>{
  const [database,cache]=await Promise.all([checkDatabase(),checkRedis()]);
  const ready=database.ok&&cache.ok;
  ok(res,{status:ready?'ready':'degraded',database,cache},ready?200:503);
});
add('GET',/^\/internal\/monitoring$/,async({req,res})=>{internal(req,'ops');const [database,cache,ledger,workerHeartbeat]=await Promise.all([checkDatabase(),checkRedis(),tx(c=>verifyLedger(c)),redis.get(config.workerHeartbeatKey)]);const workerHeartbeatAt=workerHeartbeat?new Date(workerHeartbeat):null;const workerHeartbeatAgeSeconds=workerHeartbeatAt&&Number.isFinite(workerHeartbeatAt.getTime())?Math.max(0,Math.floor((Date.now()-workerHeartbeatAt.getTime())/1000)):null;const workerRequired=isSettlementWorkerRequired(config.nonMoneyMode);const workerHealthy=!workerRequired||(workerHeartbeatAgeSeconds!==null&&workerHeartbeatAgeSeconds<=config.workerHeartbeatMaxAgeSeconds);ok(res,{status:database.ok&&cache.ok&&ledger.balanced&&workerHealthy?'healthy':'degraded',database,cache,ledger,worker:{healthy:workerHealthy,required:workerRequired,heartbeatAt:workerHeartbeat||null,heartbeatAgeSeconds:workerHeartbeatAgeSeconds,maxAgeSeconds:config.workerHeartbeatMaxAgeSeconds},queueDepth:await redis.lLen(config.queueName),metrics:{...metrics,averageLatencyMs:metrics.requests?metrics.latencyTotal/metrics.requests:0},memory:{...process.memoryUsage(),...treeMemory()},build:{commit:process.env.RAILWAY_GIT_COMMIT_SHA||null,revision:process.env.RAILWAY_GIT_COMMIT_MESSAGE||null,startedAt:new Date().toISOString()},uptimeSeconds:Math.floor(process.uptime())});});
add('GET',/^\/internal\/metrics$/,async({req,res})=>{internal(req,'ops');const q=await redis.lLen(config.queueName);const text=[`gasterus_requests_total ${metrics.requests}`,`gasterus_errors_total ${metrics.errors}`,`gasterus_rate_limited_total ${metrics.rateLimited}`,`gasterus_queue_depth ${q}`,`gasterus_process_uptime_seconds ${Math.floor(process.uptime())}`].join('\n')+'\n';res.writeHead(200,{'content-type':'text/plain; version=0.0.4','cache-control':'no-store'});res.end(text);});

add('GET',/^\/api\/member\/register\/username-availability$/,async({req,res,url})=>{internal(req,'member');await rateLimit(req,'member-register-username-check',90,60);ok(res,await registrationUsernameAvailability(url.searchParams.get('username')));});
  add('GET',/^\/api\/member\/register\/email-availability$/,async({req,res,url})=>{internal(req,'member');await rateLimit(req,'member-register-email-check',90,60);ok(res,await registrationEmailAvailability(url.searchParams.get('email')));});
add('GET',/^\/api\/member\/register\/account-availability$/,async({req,res,url})=>{internal(req,'member');await rateLimit(req,'member-register-account-check',60,60);ok(res,await registrationAccountNumberAvailability(url.searchParams.get('account')));});
add('GET',/^\/api\/member\/register\/captcha$/,async({req,res})=>{internal(req,'member');await rateLimit(req,'member-register-captcha',30,60);ok(res,await createRegistrationCaptcha());});
add('POST',/^\/api\/member\/register$/,async({req,res,ip})=>{internal(req,'member');await rateLimit(req,'member-register',8,600);const input=await body(req);await verifyRegistrationCaptcha(input);const user=await registerMember(input,ip);const result=await loginMember({username:user.username,password:input.password},ip,String(req.headers['user-agent']||''));ok(res,{user:result.user,csrfToken:result.csrfToken,token:result.token,sessionToken:result.sessionToken},201,{'set-cookie':sessionCookie('MEMBER',result.token,result.ttl)});});
add('POST',/^\/api\/member\/login$/,async({req,res,ip})=>{internal(req,'member');await rateLimit(req,'member-login',10,600);const result=await loginMember(await body(req),ip,String(req.headers['user-agent']||''));ok(res,{user:result.user,csrfToken:result.csrfToken,token:result.token,sessionToken:result.sessionToken},200,{'set-cookie':sessionCookie('MEMBER',result.token,result.ttl)});});
add('POST',/^\/api\/member\/forgot-password$/,async({req,res,ip})=>{internal(req,'member');await rateLimit(req,'member-forgot-password-ip',10,900);ok(res,await requestMemberPasswordReset(await body(req),ip,String(req.headers['user-agent']||'')));});
add('POST',/^\/api\/member\/reset-password$/,async({req,res,ip})=>{internal(req,'member');await rateLimit(req,'member-reset-password',5,900);ok(res,await resetMemberPasswordByToken(await body(req),ip));});
add('GET',/^\/api\/member\/me$/,async({req,res})=>{const s=await memberSession(req);ok(res,{user:await userById(s.userId),csrfToken:s.csrf});});
add('GET',/^\/api\/member\/site-config$/,async({req,res})=>{internal(req,'member');ok(res,await publicSiteConfig());});
add('GET',/^\/api\/member\/deposit-config$/,async({req,res})=>{await memberSession(req);ok(res,await publicDepositConfig());});
add('GET',/^\/api\/member\/payment-methods$/,async({req,res})=>{await memberSession(req);ok(res,await listPaymentMethods(false));});
add('POST',/^\/api\/member\/logout$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await logout(req,'MEMBER');ok(res,{ok:true},200,{'set-cookie':clearSessionCookie('MEMBER')});});
add('POST',/^\/api\/member\/rules\/accept$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,{acceptedAt:await acceptRules(s.userId)});});
add('GET',/^\/api\/member\/history\/betting$/,async({req,res,url})=>{
  const member=await memberSession(req);
  const limit=asInt(url.searchParams.get('limit'),20,1,100);
  const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
  if(isSupabaseMemberHistoryReadsEnabled()){
    const page=await listSupabaseMemberHistory('betting',member.userId,{limit,offset,status:url.searchParams.get('status')});
    ok(res,{items:page.items,limit:page.limit,offset:page.offset,total:page.total});
    return;
  }
  const [sportsbook,legacy]=await Promise.all([
    listMemberSportsbookTickets(member.userId,{limit,offset}),
    listMemberBets(member.userId,{limit,offset})
  ]);
  ok(res,{items:[
    ...sportsbook.tickets.map(row=>({source_type:'SPORTSBOOK_V2',...row})),
    ...legacy.map(row=>({source_type:'LEGACY_BET_ORDER',...row}))
  ],limit,offset,total:null,source:'railway'});
});
add('GET',/^\/api\/member\/history\/payouts$/,async({req,res,url})=>{
  const member=await memberSession(req);
  const limit=asInt(url.searchParams.get('limit'),20,1,100);
  const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
  if(isSupabaseMemberHistoryReadsEnabled()){
    ok(res,await listSupabaseMemberHistory('payouts',member.userId,{limit,offset}));
    return;
  }
  const result=await query(`
    SELECT t.id AS ledger_transaction_id,a.owner_user_id AS member_id,
           CASE WHEN t.reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' THEN 'SPORTSBOOK_MANUAL_REFUND'
                WHEN t.reference_type='BET_ORDER' THEN 'LEGACY_BET_PAYOUT'
                ELSE 'SPORTSBOOK_SETTLEMENT' END AS source_type,
           t.reference_type,t.reference_id,COALESCE(st.invoice,lo.invoice) AS ticket_reference,
           t.transaction_type,e.amount_signed AS amount,a.currency,
           e.balance_before,e.balance_after,t.created_at AS occurred_at,t.created_at AS source_updated_at
    FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id
    JOIN ledger_accounts a ON a.id=e.account_id
    LEFT JOIN sportsbook_v2_tickets st ON st.id::text=t.reference_id
    LEFT JOIN bet_orders lo ON lo.id::text=t.reference_id
    WHERE a.account_type='MEMBER' AND a.owner_user_id=$1 AND e.amount_signed>0
      AND (
        (t.reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND t.transaction_type=ANY($2::text[]))
        OR (t.reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND t.transaction_type='SPORTSBOOK_BET_MANUAL_VOID_REFUND')
        OR (t.reference_type='BET_ORDER' AND t.transaction_type=ANY($3::text[]))
      )
    ORDER BY t.created_at DESC
    LIMIT $4 OFFSET $5
  `,[member.userId,[
    'SPORTSBOOK_BET_PAYOUT','SPORTSBOOK_BET_VOID_REFUND','SPORTSBOOK_BET_PUSH_RETURN',
    'SPORTSBOOK_BET_PARTIAL_LOSS_RETURN'
  ],['BET_PAYOUT','BET_VOID_REFUND'],limit,offset]);
  ok(res,{items:result.rows,limit,offset,total:null,source:'railway'});
});
add('GET',/^\/api\/member\/history\/transactions$/,async({req,res,url})=>{
  const member=await memberSession(req);
  const limit=asInt(url.searchParams.get('limit'),20,1,100);
  const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
  if(isSupabaseMemberHistoryReadsEnabled()){
    ok(res,await listSupabaseMemberHistory('transactions',member.userId,{limit,offset}));
    return;
  }
  const result=await query(`
    SELECT t.id AS ledger_transaction_id,a.owner_user_id AS member_id,
           t.transaction_type,t.reference_type,t.reference_id,
           e.amount_signed AS member_amount_signed,e.balance_before,e.balance_after,
           a.currency,t.created_at AS occurred_at,t.created_at AS source_updated_at
    FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id
    JOIN ledger_accounts a ON a.id=e.account_id
    WHERE a.account_type='MEMBER' AND a.owner_user_id=$1
    ORDER BY t.created_at DESC
    LIMIT $2 OFFSET $3
  `,[member.userId,limit,offset]);
  ok(res,{items:result.rows,limit,offset,total:null,source:'railway'});
});
add('GET',/^\/api\/member\/history\/wallet-requests$/,async({req,res,url})=>{
  const member=await memberSession(req);
  const limit=asInt(url.searchParams.get('limit'),20,1,100);
  const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
  if(isSupabaseMemberHistoryReadsEnabled()){
    ok(res,await listSupabaseMemberHistory('walletRequests',member.userId,{limit,offset}));
    return;
  }
  const result=await query(`
    SELECT w.id AS wallet_request_id,w.member_id,w.request_type,w.amount,w.currency,
           w.status,w.funds_state,w.created_at,w.reviewed_at,w.settled_at,w.released_at,
           w.reversed_at,w.provider_code,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'eventType',m.event_type,'amount',m.amount,'currency',m.currency,'createdAt',m.created_at
             ) ORDER BY m.created_at,m.id)
             FROM money_transaction_events m
             WHERE m.wallet_request_id=w.id AND m.member_id=w.member_id
           ),'[]'::jsonb) AS events,
           COALESCE(w.updated_at,w.settled_at,w.reviewed_at,w.created_at) AS source_updated_at
    FROM wallet_requests w
    WHERE w.member_id=$1
    ORDER BY w.created_at DESC
    LIMIT $2 OFFSET $3
  `,[member.userId,limit,offset]);
  ok(res,{items:result.rows,limit,offset,total:null,source:'railway'});
});
add('GET',/^\/api\/member\/wallet-requests$/,async({req,res})=>{
  const member=await memberSession(req);
  if(isSupabaseMemberHistoryReadsEnabled()){
    const page=await listSupabaseMemberHistory('walletRequests',member.userId,{limit:300,offset:0});
    ok(res,page.items.map(row=>({
      id:row.wallet_request_id,requestType:row.request_type,amount:Number(row.amount),
      currency:row.currency,note:row.note,status:row.status,fundsState:row.funds_state,
      rejectionReason:row.rejection_reason,paymentMethod:row.payment_method,
      payoutSnapshot:row.payout_snapshot,referenceNumber:row.reference_number,
      proofImage:null,providerCode:row.provider_code,providerReference:row.provider_reference,
      providerStatus:row.provider_status,events:row.events,createdAt:row.created_at,
      reviewedAt:row.reviewed_at,heldAt:row.held_at,settledAt:row.settled_at,
      releasedAt:row.released_at,reversedAt:row.reversed_at,
      payoutProcessedBy:null,payoutProcessedAt:row.payout_processed_at
    })));
    return;
  }
  ok(res,await listMemberRequests(member.userId));
});
add('POST',/^\/api\/member\/qris\/create-order$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'member-qris-create',10,60);ok(res,await createQrisDeposit(s,await body(req),ip),201);});
add('GET',/^\/api\/member\/qris\/(?<id>[0-9a-f-]+)\/status$/,async({req,res,params})=>{const s=await memberSession(req);ok(res,await qrisOrderStatus(s,params.id));});
// External payment provider webhook (DANA Finish Notify). Signature-verified;
// no member session / CSRF required by design.
add('POST',/^\/api\/payment\/qris\/notify$/,async({req,res})=>{const raw=await rawBody(req);ok(res,await handleQrisNotify(raw,req.headers));});
add('POST',/^\/api\/member\/wallet-requests$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'member-wallet',12,60);ok(res,await createWalletRequest(s,await body(req,2600000),ip),201);});

add('GET',/^\/api\/member\/responsible-play$/,async({req,res})=>{const s=await memberSession(req);ok(res,await getResponsiblePlay(s.userId));});
add('POST',/^\/api\/member\/responsible-play$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await updateMemberResponsiblePlay(s,await body(req),ip));});
add('GET',/^\/api\/member\/support-cases$/,async({req,res})=>{const s=await memberSession(req);ok(res,await listMemberSupportCases(s.userId));});
add('POST',/^\/api\/member\/support-cases$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await createMemberSupportCase(s,await body(req),ip),201);});
add('GET',/^\/api\/member\/referral$/,async({req,res,url})=>{const s=await memberSession(req);ok(res,await referralOverview(s.userId,url.searchParams.get('limit')));});
add('GET',/^\/api\/member\/number-history\/markets$/,async({req,res})=>{await memberSession(req);const items=(await numberHistoryMarkets()).filter(memberMarketVisible);ok(res,items);});
add('GET',/^\/api\/member\/number-history\/(?<identifier>[^/]+)$/,async({req,res,url,params})=>{await memberSession(req);if(MEMBER_HIDDEN_TOTO_MARKETS.has(String(params.identifier||'')))return fail(res,404,'Pasaran tidak tersedia.');const result=await numberHistory(params.identifier,{limit:url.searchParams.get('limit'),offset:url.searchParams.get('offset')});if(!memberMarketVisible(result.market))return fail(res,404,'Pasaran tidak tersedia.');respondEnvelope(res,result.items,{total:result.total,market:result.market,limit:asInt(url.searchParams.get('limit'),20,1,100),offset:asInt(url.searchParams.get('offset'),0,0,1000000)});});
add('GET',/^\/api\/member\/betting-markets\/(?<identifier>[^/]+)$/,async({req,res,params})=>{await memberSession(req);ok(res,await bettingConfig(params.identifier));});
add('POST',/^\/api\/member\/lottery\/quote$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'lottery-quote',60,60);ok(res,await quoteBet(s,await body(req)));});
add('GET',/^\/api\/member\/lottery\/result-details\/(?<identifier>[^/]+)$/,async({req,res,params,url})=>{await memberSession(req);ok(res,await memberLotteryResultDetails(params.identifier,url.searchParams.get('period')));});
add('GET',/^\/api\/member\/bets$/,async({req,res,url})=>{
  const member=await memberSession(req);
  if(isSupabaseMemberHistoryReadsEnabled()){
    const limit=asInt(url.searchParams.get('limit'),100,1,100);
    const offset=asInt(url.searchParams.get('offset'),0,0,1000000);
    const page=await listSupabaseMemberHistory('betting',member.userId,{
      limit,offset,sourceType:'LEGACY_BET_ORDER',status:url.searchParams.get('status')
    });
    ok(res,page.items.map(row=>{
      const details=row.details||{};
      const items=(Array.isArray(row.legs)?row.legs:[]).map(item=>({
        lineNo:item.lineNo,type:item.betType,gameCode:item.gameCode,number:item.number,
        selection:item.selection||item.number,amount:Number(item.amount||0),
        discount:Number(item.discountPercent||0),stake:Number(item.stakeAfterDiscount||0),
        payoutMultiplier:Number(item.payoutMultiplier||0),payout:Number(item.payoutAmount||0),
        won:Boolean(item.resultMatch)
      }));
      return {
        id:row.source_id,invoice:row.ticket_reference,memberId:member.userId,
        marketId:details.marketId,marketSlug:details.marketSlug,marketName:details.marketName,
        period:details.period,gameName:details.gameName,status:row.status,
        totalStake:Number(row.stake_amount||0),amount:Number(row.stake_amount||0),
        totalPayout:Number(row.actual_payout||0),balanceBefore:details.balanceBefore??null,
        balanceAfter:details.balanceAfter??null,result:details.resultValue,
        cancellableUntil:details.cancellableUntil,placedAt:row.accepted_at,
        settledAt:row.settled_at,createdAt:row.accepted_at,updatedAt:row.source_updated_at,
        itemCount:items.length,selections:items.map(item=>item.selection).filter(Boolean).join(', '),
        items
      };
    }));
    return;
  }
  ok(res,await listMemberBets(member.userId,{
    status:url.searchParams.get('status'),limit:url.searchParams.get('limit'),offset:url.searchParams.get('offset')
  }));
});
add('POST',/^\/api\/member\/bets$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'member-bet',30,60);ok(res,await createBet(s,await body(req),{draft:false,ip}),201);});
add('POST',/^\/api\/member\/bets\/drafts$/,async({req,res,ip})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await createBet(s,await body(req),{draft:true,ip}),201);});
add('GET',/^\/api\/member\/bets\/(?<id>[0-9a-f-]+)$/,async({req,res,params})=>{const s=await memberSession(req);ok(res,await getMemberBet(s.userId,params.id));});
add('GET',/^\/api\/member\/bets\/(?<id>[0-9a-f-]+)\/receipt$/,async({req,res,params})=>{const s=await memberSession(req);ok(res,await betReceipt(s.userId,params.id));});
add('POST',/^\/api\/member\/bets\/(?<id>[0-9a-f-]+)\/submit$/,async({req,res,params,ip})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await submitDraft(s,params.id,ip));});
add('POST',/^\/api\/member\/bets\/(?<id>[0-9a-f-]+)\/cancel$/,async({req,res,params,ip})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await cancelBet(s,params.id,ip));});
add('GET',/^\/api\/member\/wallet-ledger$/,async({req,res,url})=>{
  const member=await memberSession(req);
  if(isSupabaseMemberHistoryReadsEnabled()){
    const limit=asInt(url.searchParams.get('limit'),100,1,500);
    const page=await listSupabaseMemberHistory('transactions',member.userId,{limit,offset:0});
    ok(res,page.items.map(row=>({
      direction:Number(row.member_amount_signed)<0?'DEBIT':'CREDIT',
      amount:Math.abs(Number(row.member_amount_signed)),
      balanceBefore:Number(row.balance_before),balanceAfter:Number(row.balance_after),
      reason:row.transaction_type,referenceType:row.reference_type,
      referenceId:row.reference_id,createdAt:row.occurred_at
    })));
    return;
  }
  ok(res,await walletLedger(member.userId,url.searchParams.get('limit')));
});
add('GET',/^\/api\/member\/notifications$/,async({req,res,url})=>{const s=await memberSession(req);ok(res,await listMemberNotifications(s.userId,{limit:url.searchParams.get('limit'),unreadOnly:url.searchParams.get('unreadOnly')==='true'}));});
add('POST',/^\/api\/member\/notifications\/read-all$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await markAllMemberNotificationsRead(s.userId));});
add('POST',/^\/api\/member\/notifications\/(?<id>[0-9a-f-]+)\/read$/,async({req,res,params})=>{const s=await memberSession(req);requireCsrf(req,s);ok(res,await markMemberNotificationRead(s.userId,params.id));});
add('GET',/^\/api\/member\/gaming-history$/,async({req,res,url})=>{const s=await memberSession(req);ok(res,await memberGamingHistory(s.userId,{limit:url.searchParams.get('limit')}));});
add('GET',/^\/api\/member\/casino\/providers$/,async({req,res})=>{await optionalMemberSession(req);await rateLimit(req,'casino-providers',60,60);ok(res,await casinoProviders());});
add('GET',/^\/api\/member\/casino\/games$/,async({req,res,url})=>{await optionalMemberSession(req);await rateLimit(req,'casino-games',60,60);ok(res,await casinoGames(url.searchParams.get('provider')||''));});
add('POST',/^\/api\/member\/casino\/launch$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-launch',12,60);const member=await userById(s.userId);assert(member.status==='ACTIVE',403,'Akun tidak aktif.','ACCOUNT_INACTIVE');ok(res,await launchCasinoGame(member,await body(req)));});
add('POST',/^\/api\/member\/casino\/callback$/,async({req,res})=>{try{internal(req,'member');}catch{const result={status:200,body:{success:false,msg:'Callback belum dapat diproses.',handle:false,money:0}};recordBetnexCallbackLog(null,result);return json(res,200,result.body);}let input;try{input=await body(req,65536);}catch{const result={status:200,body:{success:false,msg:'Callback payload tidak valid.',handle:false,money:0}};recordBetnexCallbackLog(null,result);return json(res,200,result.body);}try{const result=await processBetnexCallback(input);return json(res,200,result.body);}catch(error){logger.error('Betnex callback route failed',{code:error?.code||'CALLBACK_FAILED'});const result={status:200,body:{success:false,msg:'Callback belum dapat diproses.',handle:false,money:0}};recordBetnexCallbackLog(input,result);return json(res,200,result.body);}});
add('GET',/^\/api\/member\/casino\/status$/,async({req,res})=>{await optionalMemberSession(req);ok(res,casinoRapidApiStatus());});
add('GET',/^\/api\/member\/casino\/original\/status$/,async({req,res})=>{const member=await memberSession(req);await rateLimit(req,'casino-original-status',60,60);const freeSpins=config.originalCasinoEnabled?await getOriginalDemoSlotStatus(member.userId):{freeSpinsRemaining:0};ok(res,{originalCasinoEnabled:config.originalCasinoEnabled,enabled:config.originalCasinoEnabled,mode:'DEMO',...freeSpins,games:['GASTERUS_FORTUNE','GASTERUS_PLINKO','GASTERUS_FISHING','GASTERUS_CRASH','GASTERUS_BACCARAT','GASTERUS_ROULETTE']});});
add('POST',/^\/api\/member\/casino\/original\/roulette\/spin$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-roulette-spin',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);ok(res,await createOriginalDemoRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,gameCode:'GASTERUS_ROULETTE',inputPayload:{betCredits:input?.betCredits,betType:input?.betType,selection:input?.selection},createRound:()=>createOriginalRouletteSpin({betCredits:input?.betCredits,betType:input?.betType,selection:input?.selection})}));});
add('POST',/^\/api\/member\/casino\/original\/baccarat\/round$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-baccarat-round',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);ok(res,await createOriginalDemoRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,gameCode:'GASTERUS_BACCARAT',inputPayload:{betCredits:input?.betCredits,betSide:input?.betSide},createRound:()=>createOriginalBaccaratRound({betCredits:input?.betCredits,betSide:input?.betSide})}));});
add('POST',/^\/api\/member\/casino\/original\/crash\/round$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-crash-round',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);ok(res,await createOriginalDemoRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,gameCode:'GASTERUS_CRASH',inputPayload:{betCredits:input?.betCredits,cashoutX100:input?.cashoutX100},createRound:()=>createOriginalCrashDemoRound({betCredits:input?.betCredits,cashoutX100:input?.cashoutX100})}));});
add('POST',/^\/api\/member\/casino\/original\/fishing\/shot$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-fishing-shot',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);ok(res,await createOriginalDemoRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,gameCode:'GASTERUS_FISHING',inputPayload:{betCredits:input?.betCredits},createRound:()=>createOriginalFishingShot({betCredits:input?.betCredits})}));});
add('POST',/^\/api\/member\/casino\/original\/plinko\/drop$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-plinko-drop',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);ok(res,await createOriginalDemoRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,gameCode:'GASTERUS_PLINKO',inputPayload:{betCredits:input?.betCredits},createRound:()=>createOriginalPlinkoDrop({betCredits:input?.betCredits})}));});
add('POST',/^\/api\/member\/casino\/original\/slot\/spin$/,async({req,res})=>{const s=await memberSession(req);requireCsrf(req,s);await rateLimit(req,'casino-original-slot-spin',20,60);assert(config.originalCasinoEnabled,503,'Game original GASTERUS belum diaktifkan.','ORIGINAL_CASINO_DISABLED');const input=await body(req,4096);const result=await createOriginalDemoSlotRound({memberId:s.userId,idempotencyKey:input?.idempotencyKey,requestedBetCredits:input?.betCredits,createRound:createOriginalSlotSpin});ok(res,result);});
add('GET',/^\/member-api\/markets$/,async({req,res,url})=>{internal(req,'member');const limit=asInt(url.searchParams.get('limit'),100,1,100),offset=asInt(url.searchParams.get('offset'),0,0,10000),includeHistorical=url.searchParams.get('includeHistorical')==='1';const result=await listMarkets({category:url.searchParams.get('category'),q:url.searchParams.get('q'),limit:100,offset:0,includeHistorical});const visible=result.items.filter(memberMarketVisible);const page=visible.slice(offset,offset+limit);const items=page.map(x=>({slug:x.slug,code:x.code,name:x.name,result:(x.result&&/^\d{3,6}$/.test(x.result))?x.result:(x.resultTrusted?x.result:null),period:x.period,category:x.category,tags:x.tags,status:x.status,sortOrder:x.sortOrder,updatedAt:x.updatedAt,drawDate:x.drawDate,drawTime:x.drawTime,resultHistorical:Boolean(x.resultHistorical),liveVerificationStatus:x.liveVerificationStatus||null,stale:Boolean(x.stale||false),bettingStatus:x.bettingStatus||'SUSPENDED',bettingPeriod:x.bettingPeriod||null,closeAt:x.closeAt||null,bettingReady:Boolean(x.bettingReady),readinessReason:x.readinessReason||null}));respondEnvelope(res,items,{total:visible.length,limit,offset,updatedAt:items.map(x=>x.updatedAt).filter(Boolean).sort().at(-1)||null});});
// Public bank status endpoint (no auth required) — homepage bank status from payment_methods (READ-ONLY)
add('GET',/^\/api\/public\/bank-status$/,async({req,res})=>{await rateLimit(req,'public-bank-status',60,60);const {rows}=await query(`SELECT code,method_type,name,is_active,updated_at FROM payment_methods ORDER BY sort_order,name`);respondEnvelope(res,rows.map(x=>({code:x.code,name:x.name,methodType:x.method_type,active:x.is_active===true,updatedAt:x.updated_at||null})),{total:rows.length,updatedAt:rows.map(x=>x.updated_at).filter(Boolean).sort().at(-1)||null});});

// Public withdrawal ticker (no auth required) — recent APPROVED withdrawals only, names masked (READ-ONLY)
function maskTickerName(value){const s=String(value||'').trim();if(!s)return 'Anonim';return s.split(/[\s._-]+/).filter(Boolean).map(part=>part.slice(0,1)+'***').join(' ').slice(0,40);}
add('GET',/^\/api\/public\/withdrawal-ticker$/,async({req,res})=>{await rateLimit(req,'public-withdrawal-ticker',60,60);const {rows}=await query(`SELECT w.amount,w.created_at,u.username FROM wallet_requests w JOIN users u ON u.id=w.member_id WHERE w.request_type='WITHDRAW' AND w.status='APPROVED' ORDER BY w.created_at DESC LIMIT 20`);respondEnvelope(res,rows.map(x=>({name:maskTickerName(x.username),amount:Number(x.amount),status:'success',createdAt:x.created_at})),{total:rows.length,updatedAt:rows.map(x=>x.created_at).filter(Boolean).sort().at(-1)||null});});

// Public markets endpoint (no auth required) — for homepage live draw display
add('GET',/^\/api\/public\/markets$/,async({req,res,url})=>{const limit=asInt(url.searchParams.get('limit'),100,1,100),offset=asInt(url.searchParams.get('offset'),0,0,10000),includeHistorical=url.searchParams.get('includeHistorical')==='1';const result=await listMarkets({category:url.searchParams.get('category'),q:url.searchParams.get('q'),limit:100,offset:0,includeHistorical});const visible=result.items.filter(memberMarketVisible);const page=visible.slice(offset,offset+limit);const items=page.map(x=>({slug:x.slug,code:x.code,name:x.name,result:(x.result&&/^\d{3,6}$/.test(x.result))?x.result:(x.resultTrusted?x.result:null),period:x.period,category:x.category,tags:x.tags,status:x.status,sortOrder:x.sortOrder,updatedAt:x.updatedAt,drawDate:x.drawDate,drawTime:x.drawTime,resultHistorical:Boolean(x.resultHistorical),liveVerificationStatus:x.liveVerificationStatus||null,stale:Boolean(x.stale||false),bettingStatus:x.bettingStatus||'SUSPENDED',bettingPeriod:x.bettingPeriod||null,closeAt:x.closeAt||null,bettingReady:Boolean(x.bettingReady),readinessReason:x.readinessReason||null}));respondEnvelope(res,items,{total:visible.length,limit,offset,updatedAt:items.map(x=>x.updatedAt).filter(Boolean).sort().at(-1)||null});});

add('POST',/^\/api\/owner\/login$/,async({req,res,ip})=>{internal(req,'admin');await rateLimit(req,'owner-login',5,900);const result=await loginOwner(await body(req),ip,String(req.headers['user-agent']||''));ok(res,{user:result.user,csrfToken:result.csrfToken},200,{'set-cookie':sessionCookie('OWNER',result.token,result.ttl)});});
add('GET',/^\/api\/owner\/me$/,async({req,res})=>{const s=await ownerSession(req);ok(res,{user:await userById(s.userId),csrfToken:s.csrf,roles:s.roles});});
add('POST',/^\/api\/owner\/logout$/,async({req,res})=>{const s=await ownerSession(req);requireCsrf(req,s);await logout(req,'OWNER');ok(res,{ok:true},200,{'set-cookie':clearSessionCookie('OWNER')});});
add('POST',/^\/api\/owner\/password$/,async({req,res,ip})=>{const s=await ownerSession(req);requireCsrf(req,s);ok(res,await changeOwnerPassword(s,await body(req),ip));});
add('GET',/^\/api\/owner\/dashboard$/,async({req,res})=>{await ownerSession(req,'members:read');ok(res,await dashboard());});
add('GET',/^\/api\/owner\/wallet-requests$/,async({req,res,url})=>{await ownerSession(req,'wallet:read');ok(res,await allWalletRequests({status:url.searchParams.get('status'),type:url.searchParams.get('type'),search:url.searchParams.get('q'),from:url.searchParams.get('from'),to:url.searchParams.get('to'),limit:asInt(url.searchParams.get('limit'),200,1,500),offset:asInt(url.searchParams.get('offset'),0,0,100000000)}));});
add('POST',/^\/api\/owner\/wallet-requests\/(?<id>[0-9a-f-]+)\/review$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'wallet:review');requireCsrf(req,s);ok(res,await reviewWallet(s,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/wallet-requests\/(?<id>[0-9a-f-]+)\/payout$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'wallet:review');requireCsrf(req,s);await rateLimit(req,'admin-payout',30,60);ok(res,await confirmWithdrawalPayout(s,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/wallet-requests\/(?<id>[0-9a-f-]+)\/reversal$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'money:reverse');requireCsrf(req,s);ok(res,await requestWalletReversal(s,params.id,await body(req),ip),202);});
add('GET',/^\/api\/owner\/money-integrity$/,async({req,res})=>{const s=await ownerSession(req,'money:read');ok(res,await moneyIntegritySummary(s));});
add('GET',/^\/api\/owner\/members$/,async({req,res,url})=>{await ownerSession(req,'members:read');ok(res,await listMembers(asInt(url.searchParams.get('limit'),200,1,500),{offset:asInt(url.searchParams.get('offset'),0,0,100000000),search:url.searchParams.get('q'),status:url.searchParams.get('status'),membersOnly:url.searchParams.get('membersOnly')==='1'}));});
add('GET',/^\/api\/owner\/backoffice-summary$/,async({req,res})=>{await ownerSession(req,'members:read');ok(res,await backofficeSummary());});

add('GET',/^\/api\/owner\/operations-summary$/,async({req,res})=>{const st=await ownerSession(req,'members:read');ok(res,await operationsSummary(st));});
add('GET',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/player360$/,async({req,res,params})=>{const st=await ownerSession(req,'members:read');ok(res,await getPlayer360(st,params.id));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/kyc$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'compliance:write');requireCsrf(req,st);ok(res,await reviewKyc(st,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/responsible-play$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'responsible:write');requireCsrf(req,st);ok(res,await adminUpdateResponsiblePlay(st,params.id,await body(req),ip));});
add('GET',/^\/api\/owner\/compliance$/,async({req,res,url})=>{const st=await ownerSession(req,'compliance:read');ok(res,await listCompliance(st,{status:url.searchParams.get('status'),limit:url.searchParams.get('limit')}));});
add('GET',/^\/api\/owner\/risk-alerts$/,async({req,res,url})=>{const st=await ownerSession(req,'risk:read');ok(res,await listRiskAlerts(st,{status:url.searchParams.get('status')??'OPEN',limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/risk-scan$/,async({req,res,ip})=>{const st=await ownerSession(req,'risk:write');requireCsrf(req,st);ok(res,await runRiskScan(st,ip));});
add('POST',/^\/api\/owner\/risk-alerts\/(?<id>[0-9a-f-]+)$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'risk:write');requireCsrf(req,st);ok(res,await resolveRiskAlert(st,params.id,await body(req),ip));});
add('GET',/^\/api\/owner\/support-cases$/,async({req,res,url})=>{const st=await ownerSession(req,'support:write');ok(res,await listSupportCases(st,{status:url.searchParams.get('status'),limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/support-cases\/(?<id>[0-9a-f-]+)$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'support:write');requireCsrf(req,st);ok(res,await updateSupportCase(st,params.id,await body(req),ip));});
add('GET',/^\/api\/owner\/reconciliations$/,async({req,res,url})=>{const st=await ownerSession(req,'reconciliation:write');ok(res,await listReconciliations(st,{limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/reconciliations$/,async({req,res,ip})=>{const st=await ownerSession(req,'reconciliation:write');requireCsrf(req,st);ok(res,await createReconciliation(st,await body(req),ip),201);});
add('GET',/^\/api\/owner\/reports$/,async({req,res,url})=>{const st=await ownerSession(req,'reports:read');ok(res,await reportCenter(st,{days:url.searchParams.get('days')}));});
add('GET',/^\/api\/owner\/security-events$/,async({req,res,url})=>{const st=await ownerSession(req,'security:read');ok(res,await listSecurityEvents(st,{severity:url.searchParams.get('severity'),limit:url.searchParams.get('limit')}));});
add('GET',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)$/,async({req,res,params})=>{const st=await ownerSession(req,'members:read');ok(res,await getMemberDetail(st,params.id));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/profile$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'members:write');requireCsrf(req,st);ok(res,await updateMember(st,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/status$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'members:write');requireCsrf(req,st);ok(res,await setMemberStatus(st,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/reset-password$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'members:credential-reset');requireCsrf(req,st);ok(res,await resetMemberPassword(st,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/members\/(?<id>[0-9a-f-]+)\/revoke-sessions$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'sessions:revoke');requireCsrf(req,st);ok(res,await revokeMemberSessions(st,params.id,ip));});
add('GET',/^\/api\/owner\/payment-methods$/,async({req,res})=>{await ownerSession(req,'wallet:read');ok(res,await listPaymentMethods(true));});
add('POST',/^\/api\/owner\/payment-methods$/,async({req,res,ip})=>{const st=await ownerSession(req,'payments:write');requireCsrf(req,st);ok(res,await upsertPaymentMethod(st,await body(req,2600000),ip),201);});
add('POST',/^\/api\/owner\/payment-methods\/(?<id>[0-9a-f-]+)\/status$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'payments:write');requireCsrf(req,st);ok(res,await setPaymentMethodActive(st,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/media\/authorize$/,async({req,res})=>{const st=await ownerSession(req,'content:write');requireCsrf(req,st);await rateLimit(req,'owner-media-upload',30,3600);ok(res,{authorized:true});});
add('GET',/^\/api\/owner\/banners$/,async({req,res,url})=>{await ownerSession(req,'members:read');ok(res,await listBanners(true,url.searchParams.get('placement')||''));});
add('POST',/^\/api\/owner\/banners$/,async({req,res,ip})=>{const st=await ownerSession(req,'content:write');requireCsrf(req,st);ok(res,await upsertBanner(st,await body(req,2600000),ip),201);});
add('POST',/^\/api\/owner\/banners\/(?<id>[0-9a-f-]+)\/delete$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'content:write');requireCsrf(req,st);ok(res,await deleteBanner(st,params.id,ip));});
add('GET',/^\/api\/owner\/promotions$/,async({req,res})=>{await ownerSession(req,'members:read');ok(res,await listPromotions(true));});
add('POST',/^\/api\/owner\/promotions$/,async({req,res,ip})=>{const st=await ownerSession(req,'content:write');requireCsrf(req,st);ok(res,await upsertPromotion(st,await body(req,2600000),ip),201);});
add('POST',/^\/api\/owner\/promotions\/(?<id>[0-9a-f-]+)\/delete$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'content:write');requireCsrf(req,st);ok(res,await deletePromotion(st,params.id,ip));});
add('GET',/^\/api\/owner\/settings$/,async({req,res})=>{const st=await ownerSession(req,'settings:write');ok(res,await listSettings(st));});
add('POST',/^\/api\/owner\/settings\/(?<key>[a-zA-Z0-9._-]+)$/,async({req,res,params,ip})=>{const st=await ownerSession(req,'settings:write');requireCsrf(req,st);ok(res,await saveSetting(st,params.key,await body(req),ip));});
add('GET',/^\/api\/owner\/audit$/,async({req,res,url})=>{await ownerSession(req,'audit:read');ok(res,await auditList(asInt(url.searchParams.get('limit'),200,1,1000),{offset:asInt(url.searchParams.get('offset'),0,0,100000000),search:url.searchParams.get('q'),from:url.searchParams.get('from'),to:url.searchParams.get('to')}));});
add('GET',/^\/api\/owner\/referrals$/,async({req,res,url})=>{await ownerSession(req,'members:read');ok(res,await referrals(url.searchParams.get('limit')));});
add('GET',/^\/api\/owner\/collector\/status$/,async({req,res})=>{await ownerSession(req,'bets:read');const summary=await query(`SELECT verification_status,COUNT(*)::int count,MAX(source_updated_at) max_source_updated_at FROM markets GROUP BY verification_status`);const counts=Object.fromEntries(summary.rows.map(x=>[x.verification_status,x.count]));const latest=summary.rows.map(x=>x.max_source_updated_at).filter(Boolean).sort((a,b)=>new Date(b)-new Date(a))[0]||null;ok(res,{reference:{summary:{verified:counts.VERIFIED||0,singleSource:counts.SINGLE_SOURCE||0,conflict:counts.CONFLICT||0,sourceUnavailable:counts.SOURCE_UNAVAILABLE||0,unmapped:counts.UNMAPPED||0},mode:'AUTO_MULTI_SOURCE_COLLECTOR',ingestionEndpoint:'/api/v1/results',lastDatabaseSourceUpdateAt:latest,collector:await totoCollectorStatus()}});});
add('POST',/^\/api\/owner\/collector\/run$/,async({req,res})=>{const s=await ownerSession(req,'markets:write');requireCsrf(req,s);const result=await runTotoCollector({reason:'owner-manual'});ok(res,{accepted:true,summary:result.summary,sources:result.sources,lastSuccessAt:result.lastSuccessAt},200);});
add('GET',/^\/api\/owner\/bets$/,async({req,res,url})=>{await ownerSession(req,'bets:read');ok(res,await listAllBets({status:url.searchParams.get('status'),marketId:url.searchParams.get('marketId'),period:url.searchParams.get('period'),username:url.searchParams.get('username'),search:url.searchParams.get('q'),from:url.searchParams.get('from'),to:url.searchParams.get('to'),limit:asInt(url.searchParams.get('limit'),200,1,1000),offset:asInt(url.searchParams.get('offset'),0,0,100000000)}));});
add('GET',/^\/api\/owner\/bets\/(?<identifier>[^/]+)$/,async({req,res,params})=>{await ownerSession(req,'bets:read');ok(res,await getAnyBet(params.identifier));});
add('GET',/^\/api\/owner\/betting-markets$/,async({req,res,url})=>{await ownerSession(req,'bets:read');ok(res,await listBettingMarkets({status:url.searchParams.get('status'),q:url.searchParams.get('q'),limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/betting-markets\/(?<identifier>[^/]+)$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'markets:write');requireCsrf(req,s);ok(res,await updateBettingConfig(s,params.identifier,await body(req),ip));});
add('POST',/^\/api\/owner\/lottery-games\/(?<identifier>[^/]+)\/(?<gameCode>[^/]+)$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'markets:write');requireCsrf(req,s);ok(res,await updateLotteryGameConfig(s,params.identifier,params.gameCode,await body(req),ip));});
add('GET',/^\/api\/owner\/game-ev-audit\/(?<identifier>[^/]+)$/,async({req,res,params,url})=>{await ownerSession(req,'bets:read');ok(res,await gameEvAudit(params.identifier,{period:url.searchParams.get('period'),limit:url.searchParams.get('limit')}));});
add('GET',/^\/api\/owner\/lottery-exposure\/(?<identifier>[^/]+)$/,async({req,res,params,url})=>{await ownerSession(req,'bets:read');ok(res,await lotteryExposureSnapshot(params.identifier,{period:url.searchParams.get('period'),gameCode:url.searchParams.get('gameCode'),limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/lottery-selection-limits\/(?<identifier>[^/]+)$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'markets:write');requireCsrf(req,s);ok(res,await updateSelectionLimit(s,params.identifier,await body(req),ip));});
add('POST',/^\/api\/owner\/bets\/settle$/,async({req,res,ip})=>{const s=await ownerSession(req,'settlements:request');requireCsrf(req,s);ok(res,await requestSettlement(s,await body(req),'SETTLEMENT',ip),202);});
add('POST',/^\/api\/owner\/bets\/void$/,async({req,res,ip})=>{const s=await ownerSession(req,'settlements:request');requireCsrf(req,s);ok(res,await requestSettlement(s,await body(req),'VOID',ip),202);});
add('GET',/^\/internal\/casino\/diagnose$/,async({req,res,url})=>{internal(req,'ops');ok(res,await diagnoseCasinoUpstream(url.searchParams.get('provider')||'PGSOFT'));});
add('GET',/^\/api\/owner\/approvals$/,async({req,res,url})=>{const s=await ownerSession(req,'approvals:read');ok(res,await listApprovals(s,{status:url.searchParams.get('status')||'PENDING',limit:url.searchParams.get('limit')}));});
add('POST',/^\/api\/owner\/approvals\/(?<id>[0-9a-f-]+)\/decision$/,async({req,res,params,ip})=>{const s=await ownerSession(req,'approvals:approve');requireCsrf(req,s);ok(res,await decideApproval(s,params.id,await body(req),ip));});
add('POST',/^\/api\/owner\/roles\/assign$/,async({req,res,ip})=>{const s=await ownerSession(req,'roles:write');requireCsrf(req,s);ok(res,await assignRole(s,await body(req),ip),202);});

add('GET',/^\/api\/v1\/betting-markets$/,async({req,res,url})=>{await authenticateApiKey(req,'bets:read');ok(res,await listBettingMarkets({status:url.searchParams.get('status'),q:url.searchParams.get('q'),limit:url.searchParams.get('limit')}));});
add('GET',/^\/api\/v1\/bets$/,async({req,res,url})=>{await authenticateApiKey(req,'bets:read');ok(res,await listAllBets({status:url.searchParams.get('status'),marketId:url.searchParams.get('marketId'),period:url.searchParams.get('period'),username:url.searchParams.get('username'),limit:url.searchParams.get('limit'),offset:url.searchParams.get('offset')}));});
add('GET',/^\/api\/v1\/bets\/(?<identifier>[^/]+)$/,async({req,res,params})=>{await authenticateApiKey(req,'bets:read');ok(res,await getAnyBet(params.identifier));});
add('POST',/^\/api\/v1\/payment-events\/(?<provider>[A-Za-z0-9_-]+)$/,async({req,res,params,ip})=>{const key=await authenticateApiKey(req,'payments:callback');ok(res,await ingestProviderEvent(key,params.provider,await body(req,300000),ip),202);});
add('POST',/^\/api\/v1\/results$/,async({req,res})=>{const key=await authenticateApiKey(req,'results:write');const input=await body(req);const m=(await query(`SELECT * FROM markets WHERE slug=$1 OR code=$1 OR id::text=$1 LIMIT 1`,[String(input.market||'')])).rows[0];assert(m,404,'Pasaran tidak ditemukan.','MARKET_NOT_FOUND');assert(/^\d{3,6}$/.test(String(input.result||'')),400,'Format hasil tidak valid.','RESULT_INVALID');const period=String(input.period||'').trim().slice(0,80);assert(period,400,'Periode hasil wajib dikirim oleh source eksternal.','RESULT_PERIOD_REQUIRED');const drawDate=String(input.drawDate||'').trim();if(drawDate)assert(/^\d{4}-\d{2}-\d{2}$/.test(drawDate),400,'Tanggal hasil tidak valid.','RESULT_DRAW_DATE_INVALID');const sourceName=`INGESTED:${String(key.name||'api-key').replace(/[^A-Za-z0-9_.-]/g,'_').slice(0,80)}`;await appendMarketHistory({marketId:m.id,period,result:String(input.result),drawDate:drawDate||null,drawTime:input.drawTime||null,sourceName,sourceUpdatedAt:new Date()});const details=input.resultDetails;if(details&&typeof details==='object'){const digits=v=>v==null?null:String(v).replace(/\D/g,'').slice(0,6)||null;const list=v=>Array.isArray(v)?v.map(x=>digits(x)).filter(Boolean).slice(0,50):[];await query(`INSERT INTO market_result_details(market_id,period,first_prize,second_prize,third_prize,special_numbers,consolation_numbers,raw_payload,verification_status,source_name,updated_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,'SINGLE_SOURCE',$9,now()) ON CONFLICT(market_id,period) DO UPDATE SET first_prize=excluded.first_prize,second_prize=excluded.second_prize,third_prize=excluded.third_prize,special_numbers=excluded.special_numbers,consolation_numbers=excluded.consolation_numbers,raw_payload=excluded.raw_payload,verification_status='SINGLE_SOURCE',source_name=excluded.source_name,updated_at=now()`,[m.id,period,digits(details.firstPrize),digits(details.secondPrize),digits(details.thirdPrize),JSON.stringify(list(details.special)),JSON.stringify(list(details.consolation)),JSON.stringify(details),sourceName]);}ok(res,{market:m.slug,period,result:String(input.result),verificationStatus:'SINGLE_SOURCE',published:false,resultDetailsStored:Boolean(details)},202);});

function respondEnvelope(res,data,meta){const payload=Buffer.from(JSON.stringify({data,meta}));res.writeHead(200,{'content-type':'application/json; charset=utf-8','content-length':payload.length,'cache-control':'no-store'});res.end(payload);}
function matchRoute(method,path){for(const r of routes){if(r.method!==method)continue;const m=r.pattern.exec(path);if(m)return{route:r,params:m.groups||{}};}return null;}
// ---------------------------------------------------------------------------
// CORS middleware — central cross-origin handler.
// Railway deploy exposes core (port 8080) behind the gateway/static Pages, so
// the core HTTP layer is the authoritative place where cross-origin member
// requests must be allowed. The list of allowed origins is built from:
//  1. FORCED_MEMBER_ORIGINS — always-on fallback (first-party + preview). Never
//     removed by env so a fresh deploy works with zero env tuning.
//  2. ALLOWED_MEMBER_ORIGIN — optional comma-separated env override, MERGED
//     with the fallback (not replacing it).
//  3. ALLOWED_ADMIN_ORIGIN  — optional admin-side override (merged too).
const FORCED_MEMBER_ORIGINS = new Set([
  'https://gasterus-v3.pages.dev',
]);
function memberAllowedOrigins(){
  const extra = String(config.allowedMemberOrigin || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const set = new Set(FORCED_MEMBER_ORIGINS);
  for (const origin of extra) set.add(origin);
  return set;
}
function corsOriginFor(req){
  const origin = String(req.headers.origin || '');
  if (!origin) return null;
  if (FORCED_MEMBER_ORIGINS.has(origin)) return origin;
  if (config.allowedMemberOrigin && memberAllowedOrigins().has(origin)) return origin;
  if (config.allowedAdminOrigin && String(config.allowedAdminOrigin || '').split(',').map(v => v.trim()).filter(Boolean).includes(origin)) return origin;
  return null;
}
function corsHeaders(req){
  const origin = corsOriginFor(req);
  if (!origin) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-csrf-token, x-api-key',
    'access-control-max-age': '600',
  };
}
export function createApp(){return createServer(async(req,res)=>{securityHeaders(res);const originalWriteHead=res.writeHead;res.writeHead=function(statusCode,statusMessage,headers){if(req.ownerSessionRefreshCookie&&!res.hasHeader('set-cookie'))res.setHeader('set-cookie',req.ownerSessionRefreshCookie);return originalWriteHead.call(this,statusCode,statusMessage,headers);};const cors=corsHeaders(req);if(req.method==='OPTIONS'&&cors){res.writeHead(204,{...cors,'content-length':'0'});res.end();return;}if(cors){for(const[key,value]of Object.entries(cors))res.setHeader(key,value);}wrapGzip(req,res);const began=performance.now();metrics.requests++;const url=new URL(req.url||'/','http://internal');const match=matchRoute(req.method||'GET',url.pathname);if(!match){
  if(url.pathname.startsWith('/api/owner/')){
    logger.warn('OWNER route not registered for request',{
      method:String(req.method||'GET'),
      request_path:url.pathname.slice(0,200)
    });
  }
  return fail(res,new AppError(404,'Not found','NOT_FOUND'));
}try{if(config.nonMoneyMode&&shouldBlockNonMoneyModeRequest(req.method,url.pathname))return fail(res,new AppError(403,'Mode hiburan aktif: transaksi uang tidak tersedia.','NON_MONEY_MODE'));await match.route.handler({req,res,url,params:match.params,ip:clientIp(req)})}catch(error){metrics.errors++;logger.error('Request failed',{method:req.method,path:url.pathname,status:error.status||500,code:error.code,error:error.message});fail(res,error);}finally{metrics.latencyTotal+=performance.now()-began;}});}
export async function initialize(){await connectRedis();await probeDatabaseRuntime('api_staging');await checkDatabase();startSupabaseMemberHistorySyncWorker();}

// Cron-like scheduler: checks every 30 seconds for markets whose closeAt has passed
// and automatically sets bettingStatus to CLOSED without waiting for iframe
let marketCloseInterval = null;
async function runMarketCloseCheck(){
  try{
    const result=await query(`UPDATE market_betting_configs SET betting_status='CLOSED',updated_at=now() WHERE betting_status='OPEN' AND close_at IS NOT NULL AND close_at<=now() RETURNING market_id`);
    if(result.rowCount>0){
      logger.info('Auto-closed markets',{count:result.rowCount,marketIds:result.rows.map(r=>r.market_id)});
    }
  }catch(err){
    logger.error('Market close scheduler error',{error:err.message});
  }
}
export function startMarketCloseScheduler(){
  if(marketCloseInterval) clearInterval(marketCloseInterval);
  // Run immediately on start, then every 30 seconds
  runMarketCloseCheck();
  marketCloseInterval=setInterval(runMarketCloseCheck,30000);
  logger.info('Market close scheduler started',{intervalMs:30000});
  return ()=>{if(marketCloseInterval){clearInterval(marketCloseInterval);marketCloseInterval=null;}};
}
