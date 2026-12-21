import { randomUUID, timingSafeEqual } from 'node:crypto';
import { query, tx } from './db.js';
import { redis } from './redis.js';
import { config } from './config.js';
import { AppError, assert } from './errors.js';
import { apiKeyHash, decryptSecret, encryptSecret, generateTotpSecret, hashPassword, hmac, randomToken, verifyPassword, verifyTotp } from './security.js';
import { bearerToken, cookie, cookies } from './http.js';
import { audit } from './audit.js';
import { recordSecurityEvent } from './security-events.js';
import { isValidMemberEmail, isValidMemberPassword, isValidMemberUsername } from './registration-policy.js';

const cookieNames={MEMBER:'a7_member_session',OWNER:'a7_owner_session'};
const sessionKey=(channel,token)=>`session:${channel.toLowerCase()}:${hmac(token)}`;
function sanitizeUser(row,roles=[]) { return {id:row.id,username:row.username,email:row.email,phone:row.phone,status:row.status,balance:Number(row.current_balance||0),bankName:row.bank_name||null,accountName:row.account_name||null,accountNumber:row.account_number||null,rulesAccepted:Boolean(row.rules_accepted_at),mfaEnabled:Boolean(row.mfa_enabled),roles}; }
export async function userById(id) {
  const {rows}=await query(`SELECT u.*,a.current_balance FROM users u LEFT JOIN ledger_accounts a ON a.owner_user_id=u.id WHERE u.id=$1`,[id]);
  if(!rows[0])throw new AppError(404,'Akun tidak ditemukan.','USER_NOT_FOUND');
  const roleRows=await query('SELECT role_code FROM user_roles WHERE user_id=$1 ORDER BY role_code',[id]);
  return sanitizeUser(rows[0],roleRows.rows.map(x=>x.role_code));
}
async function createSession(user,channel,roles=[],extra={}) {
  const token=randomToken(40),csrf=randomToken(24),ttl=channel==='OWNER'?config.ownerSessionTtl:config.memberSessionTtl;
  const value={userId:user.id,channel,csrf,roles,createdAt:new Date().toISOString(),...extra};
  await redis.set(sessionKey(channel,token),JSON.stringify(value),{EX:ttl});
  return {token,sessionToken:token,csrfToken:csrf,user:sanitizeUser(user,roles),ttl};
}
export async function session(request,channel) {
  // Accept the session token from the HttpOnly cookie (same-origin) OR from the
  // Authorization: Bearer header (token stored in localStorage). The header path is
  // mandatory when the member frontend is served from a different site than the API
  // and browsers block third-party cookies, so the cookie round-trip never happens.
  const token=cookies(request)[cookieNames[channel]] || bearerToken(request);
  if(!token)throw new AppError(401,'Sesi tidak tersedia.','AUTH_REQUIRED');
  const key=sessionKey(channel,token);
  const raw=await redis.get(key);
  if(!raw)throw new AppError(401,'Sesi telah berakhir.','SESSION_EXPIRED');
  // R6.94: OWNER sessions use an idle timeout — every authenticated activity slides
  // the Redis expiry forward (max 15 minutes of inactivity logs the operator out).
  if(channel==='OWNER'){
    const extended=await redis.expire(key,config.ownerSessionTtl).catch(()=>false);
    if(extended)request.ownerSessionRefreshCookie=sessionCookie('OWNER',token,config.ownerSessionTtl);
  }
  const value=JSON.parse(raw); value.token=token;
  return value;
}
export function sessionCookie(channel,token,ttl) { return cookie(cookieNames[channel],token,ttl,config.cookieSecure); }
export function clearSessionCookie(channel) { return cookie(cookieNames[channel],'',0,config.cookieSecure); }
export function requireCsrf(request,s) { assert(request.headers['x-csrf-token']===s.csrf,403,'Token keamanan tidak valid.','CSRF_INVALID'); }
export async function logout(request,channel) { const s=await session(request,channel); await redis.del(sessionKey(channel,s.token)); if(channel==='OWNER')await audit({actorId:s.userId,actorRole:'OWNER',action:'OWNER_LOGOUT',targetType:'SESSION',targetId:hmac(s.token)}); return s; }
export function hasPermission(s,permission) {
  if(s.roles?.includes('OWNER'))return true;
  const rolePermissions={
    SUPERVISOR:['approvals:read','approvals:approve','bets:read','wallet:read','members:read','content:write','compliance:read','risk:read','support:write','reports:read','money:read'],
    FINANCE:['wallet:read','wallet:review','members:read','payments:write','reconciliation:write','reports:read','money:read','money:reverse'],
    RESULT_OPERATOR:['bets:read','markets:write','settlements:request'],
    SUPPORT:['members:read','bets:read','wallet:read','support:write','compliance:read'],
    SECURITY:['audit:read','roles:write','mfa:reset','sessions:revoke','members:credential-reset','security:read','risk:read','risk:write','compliance:read','compliance:write','responsible:write'],
    COMPLIANCE:['members:read','compliance:read','compliance:write','responsible:write','risk:read','risk:write','reports:read'],
    ANALYST:['members:read','wallet:read','bets:read','reports:read','risk:read']
  };
  return s.roles?.some(role=>rolePermissions[role]?.includes(permission));
}
export function requirePermission(s,permission){assert(hasPermission(s,permission),403,'Akses tidak diizinkan.','FORBIDDEN');}

export async function registerMember(input,ip='') {
  const username=String(input.username||'').trim(); const email=String(input.email||'').trim().toLowerCase()||null;
  const password=String(input.password??'');
  assert(isValidMemberUsername(username),400,'Username harus 3-12 karakter dan hanya berisi huruf, angka, atau garis bawah.','USERNAME_INVALID');
  assert(email&&isValidMemberEmail(email),400,'Email wajib diisi dengan format valid seperti nama@gmail.com.','EMAIL_INVALID');
  assert(isValidMemberPassword(password),400,'Password harus 8-72 karakter serta mengandung huruf dan angka.','PASSWORD_INVALID');
  const existing=await query('SELECT 1 FROM users WHERE username=$1 LIMIT 1',[username]);
  assert(!existing.rows[0],409,'Username sudah digunakan. Gunakan username lain.','USERNAME_TAKEN');
  if(email){
    const emailExists=await query('SELECT 1 FROM users WHERE email=$1 LIMIT 1',[email]);
    assert(!emailExists.rows[0],409,'Email sudah terdaftar. Gunakan email lain.','EMAIL_TAKEN');
  }
  const accountNumber=String(input.accountNumber||'').trim();
  if(accountNumber){
    const accExists=await query(`SELECT 1 FROM users u WHERE u.account_number=$1 AND btrim(u.account_number)<>'' AND NOT EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id) LIMIT 1`,[accountNumber]);
    assert(!accExists.rows[0],409,'Nomor rekening sudah digunakan. Gunakan nomor rekening lain.','ACCOUNT_NUMBER_TAKEN');
  }
  const passwordHash=await hashPassword(password);
  const id=randomUUID(),accountId=randomUUID(),code=`A7${randomToken(7).replace(/[-_]/g,'').slice(0,9).toUpperCase()}`;
  let referrer=null;
  try {
    await tx(async client=>{
      if(input.referralCode){const r=await client.query(`SELECT member_id FROM member_referral_profiles WHERE invite_code=$1`,[String(input.referralCode).trim()]);referrer=r.rows[0]?.member_id||null;assert(referrer,400,'Kode referral tidak valid.','REFERRAL_INVALID');}
      await client.query(`INSERT INTO users(id,username,email,phone,password_hash,bank_name,account_name,account_number,referral_code)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,username,email,String(input.phone||'').slice(0,30)||null,passwordHash,String(input.bankName||'').slice(0,40)||null,String(input.accountName||'').slice(0,80)||null,String(input.accountNumber||'').slice(0,80)||null,code]);
      await client.query(`INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance) VALUES($1,$2,$3,'MEMBER',0)`,[accountId,id,`MEMBER:${id}`]);
      await client.query(`INSERT INTO member_referral_profiles(member_id,invite_code,referred_by_member_id) VALUES($1,$2,$3)`,[id,code,referrer]);
      if(referrer)await client.query(`INSERT INTO referral_relationships(id,referrer_id,referred_member_id,invite_code) VALUES($1,$2,$3,$4)`,[randomUUID(),referrer,id,String(input.referralCode).trim()]);
    },{isolation:'SERIALIZABLE'});
  } catch (error) {
    if (error?.code === '23505' && String(error?.constraint || '').toLowerCase().includes('username')) throw new AppError(409,'Username sudah digunakan. Gunakan username lain.','USERNAME_TAKEN');
    if (error?.code === '23505' && String(error?.constraint || '').toLowerCase().includes('email')) throw new AppError(409,'Email sudah terdaftar. Gunakan email lain.','EMAIL_TAKEN');
    throw error;
  }
  await audit({actorId:id,actorRole:'MEMBER',action:'MEMBER_REGISTERED',targetType:'USER',targetId:id,ip});
  return userById(id);
}
export async function loginMember(input,ip='',userAgent='') {
  const username=String(input.username||'').trim();
  let {rows}=await query(`SELECT u.*,a.current_balance FROM users u JOIN ledger_accounts a ON a.owner_user_id=u.id WHERE u.username=$1`,[username]);
  if(!rows.length&&username)rows=(await query(`SELECT u.*,a.current_balance FROM users u JOIN ledger_accounts a ON a.owner_user_id=u.id WHERE lower(u.username)=lower($1)`,[username])).rows;
  const user=rows[0]; const valid=Boolean(user&&await verifyPassword(input.password,user.password_hash));
  if(!valid){await recordSecurityEvent({memberId:user?.id||null,channel:'MEMBER',eventType:'MEMBER_LOGIN_FAILED',severity:'MEDIUM',usernameHint:username,ip,userAgent});assert(false,401,'Username atau password salah.','LOGIN_FAILED');}
  if(user.status!=='ACTIVE'){await recordSecurityEvent({memberId:user.id,channel:'MEMBER',eventType:'MEMBER_LOGIN_BLOCKED',severity:'HIGH',usernameHint:username,ip,userAgent,details:{status:user.status}});assert(false,403,'Akun tidak aktif.','ACCOUNT_INACTIVE');}
  const roleRows=await query('SELECT role_code FROM user_roles WHERE user_id=$1',[user.id]); const roles=roleRows.rows.map(x=>x.role_code);
  assert(!roles.length,403,'Gunakan portal pengelola untuk akun ini.','CHANNEL_INVALID');
  const result=await createSession(user,'MEMBER',[]); await recordSecurityEvent({memberId:user.id,channel:'MEMBER',eventType:'MEMBER_LOGIN_SUCCESS',severity:'INFO',usernameHint:username,ip,userAgent});await audit({actorId:user.id,actorRole:'MEMBER',action:'MEMBER_LOGIN',targetType:'SESSION',targetId:hmac(result.token),ip}); return result;
}
function ownerMfaPayload(encoded){
  const value=JSON.parse(decryptSecret(encoded));
  assert(value&&value.version===1&&typeof value.secret==='string'&&Array.isArray(value.recoveryHashes),500,'Konfigurasi MFA OWNER tidak valid.','OWNER_MFA_STATE_INVALID');
  return value;
}
function ownerRecoveryHash(code){
  const normalized=String(code||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
  return normalized.length>=10&&normalized.length<=32?hmac('OWNER_MFA_RECOVERY:'+normalized):'';
}
function constantTimeHexEqual(left,right){
  if(!/^[a-f0-9]{64}$/.test(String(left))||!/^[a-f0-9]{64}$/.test(String(right)))return false;
  return timingSafeEqual(Buffer.from(left,'hex'),Buffer.from(right,'hex'));
}
async function consumeOwnerRecoveryCode(userId,code){
  const target=ownerRecoveryHash(code);
  if(!target)return false;
  return tx(async client=>{
    const locked=await client.query('SELECT mfa_secret_encrypted FROM users WHERE id=$1 AND mfa_enabled=TRUE FOR UPDATE',[userId]);
    if(!locked.rows[0]?.mfa_secret_encrypted)return false;
    const payload=ownerMfaPayload(locked.rows[0].mfa_secret_encrypted);
    const index=payload.recoveryHashes.findIndex(hash=>constantTimeHexEqual(hash,target));
    if(index<0)return false;
    payload.recoveryHashes.splice(index,1);
    await client.query('UPDATE users SET mfa_secret_encrypted=$1,updated_at=now() WHERE id=$2',[encryptSecret(JSON.stringify(payload)),userId]);
    return true;
  });
}
export async function loginOwner(input,ip='',userAgent='') {
  const username=String(input.username||'').trim();
  assert(username.length>=3&&username.length<=64,401,'Username atau password salah.','LOGIN_FAILED');
  const {rows}=await query(`SELECT u.*,a.current_balance FROM users u LEFT JOIN ledger_accounts a ON a.owner_user_id=u.id WHERE u.username=$1`,[username]);
  const user=rows[0]; const valid=Boolean(user&&await verifyPassword(input.password,user.password_hash));
  if(!valid){await recordSecurityEvent({memberId:user?.id||null,channel:'ADMIN',eventType:'ADMIN_LOGIN_FAILED',severity:'HIGH',usernameHint:username,ip,userAgent});assert(false,401,'Username atau password salah.','LOGIN_FAILED');}
  assert(user.status==='ACTIVE',403,'Akun tidak aktif.','ACCOUNT_INACTIVE');
  const roleRows=await query('SELECT role_code FROM user_roles WHERE user_id=$1',[user.id]); const roles=roleRows.rows.map(x=>x.role_code); assert(roles.includes('OWNER'),403,'Akun tidak memiliki akses OWNER.','CHANNEL_INVALID');
  let mfaRecoveryRequired=false;
  if(user.mfa_enabled===true){
    assert(user.mfa_secret_encrypted,503,'Konfigurasi MFA OWNER tidak tersedia.','OWNER_MFA_UNAVAILABLE');
    const payload=ownerMfaPayload(user.mfa_secret_encrypted);
    const totpValid=String(input.totpCode||'').trim()&&verifyTotp(payload.secret,input.totpCode);
    if(!totpValid){
      if(!String(input.recoveryCode||'').trim()){
        await recordSecurityEvent({memberId:user.id,channel:'ADMIN',eventType:'OWNER_MFA_CHALLENGE_FAILED',severity:'HIGH',usernameHint:username,ip,userAgent});
        assert(false,401,'Kode autentikator atau recovery code wajib diisi.','OWNER_MFA_REQUIRED');
      }
      const consumed=await consumeOwnerRecoveryCode(user.id,input.recoveryCode);
      if(!consumed){
        await recordSecurityEvent({memberId:user.id,channel:'ADMIN',eventType:'OWNER_MFA_CHALLENGE_FAILED',severity:'HIGH',usernameHint:username,ip,userAgent});
        assert(false,401,'Kode autentikator atau recovery code tidak valid.','OWNER_MFA_INVALID');
      }
      mfaRecoveryRequired=true;
      await recordSecurityEvent({memberId:user.id,channel:'ADMIN',eventType:'OWNER_MFA_RECOVERY_LOGIN',severity:'HIGH',usernameHint:username,ip,userAgent});
    }
  }
  const result=await createSession(user,'OWNER',['OWNER'],{mfaVerified:user.mfa_enabled===true&&!mfaRecoveryRequired,mfaRecoveryRequired});
  result.user={...result.user,mfaRecoveryRequired};
  await recordSecurityEvent({memberId:user.id,channel:'ADMIN',eventType:'ADMIN_LOGIN_SUCCESS',severity:mfaRecoveryRequired?'HIGH':'INFO',usernameHint:username,ip,userAgent});
  await audit({actorId:user.id,actorRole:'OWNER',action:mfaRecoveryRequired?'OWNER_MFA_RECOVERY_LOGIN':'OWNER_LOGIN',targetType:'SESSION',targetId:hmac(result.token),ip});
  return result;
}
export async function startOwnerMfaEnrollment(ownerSession,input){
  assert(ownerSession.channel==='OWNER'&&ownerSession.roles?.includes('OWNER'),403,'Akses tidak diizinkan.','FORBIDDEN');
  const current=(await query(`SELECT password_hash FROM users WHERE id=$1 AND status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role_code='OWNER')`,[ownerSession.userId])).rows[0];
  assert(current&&await verifyPassword(input.currentPassword,current.password_hash),401,'Password saat ini tidak sesuai.','CURRENT_PASSWORD_INVALID');
  const secret=generateTotpSecret();
  const pendingKey=`owner:mfa:enroll:${ownerSession.userId}:${hmac(ownerSession.token)}`;
  await redis.set(pendingKey,encryptSecret(secret),{EX:600});
  return {secret,otpauthUri:`otpauth://totp/GASTERUS:OWNER?secret=${secret}&issuer=GASTERUS&algorithm=SHA1&digits=6&period=30`,expiresInSeconds:600};
}
export async function confirmOwnerMfaEnrollment(ownerSession,code,ip=''){
  assert(ownerSession.channel==='OWNER'&&ownerSession.roles?.includes('OWNER'),403,'Akses tidak diizinkan.','FORBIDDEN');
  const pendingKey=`owner:mfa:enroll:${ownerSession.userId}:${hmac(ownerSession.token)}`;
  const encryptedPending=await redis.get(pendingKey);
  const secret=encryptedPending?decryptSecret(encryptedPending):null;
  assert(secret,410,'Sesi enrollment MFA telah kedaluwarsa. Mulai ulang enrollment.','OWNER_MFA_ENROLLMENT_EXPIRED');
  assert(verifyTotp(secret,code),401,'Kode TOTP tidak valid. Periksa jam perangkat dan coba lagi.','OWNER_MFA_CODE_INVALID');
  const recoveryCodes=Array.from({length:10},()=>randomToken(12).replace(/[-_]/g,'').toUpperCase().slice(0,16));
  const payload={version:1,secret,recoveryHashes:recoveryCodes.map(ownerRecoveryHash)};
  const updated=await query(`UPDATE users SET mfa_enabled=TRUE,mfa_secret_encrypted=$1,updated_at=now() WHERE id=$2 AND status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles WHERE user_id=$2 AND role_code='OWNER') RETURNING id`,[encryptSecret(JSON.stringify(payload)),ownerSession.userId]);
  assert(updated.rows[0],409,'Akun OWNER berubah saat enrollment. Coba kembali.','OWNER_MFA_ENROLLMENT_CONFLICT');
  await redis.del(pendingKey);
  const sessionKeyForOwner=sessionKey('OWNER',ownerSession.token);
  const rawSession=await redis.get(sessionKeyForOwner);
  if(rawSession){
    const value=JSON.parse(rawSession);
    value.mfaVerified=true;
    delete value.mfaRecoveryRequired;
    await redis.set(sessionKeyForOwner,JSON.stringify(value),{EX:config.ownerSessionTtl});
  }
  await audit({actorId:ownerSession.userId,actorRole:'OWNER',action:'OWNER_MFA_ENROLLED',targetType:'USER',targetId:ownerSession.userId,details:{recoveryCodesIssued:recoveryCodes.length},ip});
  await recordSecurityEvent({memberId:ownerSession.userId,channel:'ADMIN',eventType:'OWNER_MFA_ENROLLED',severity:'HIGH',ip});
  return {enabled:true,recoveryCodes};
}
export async function changeOwnerPassword(ownerSession,input,ip=''){
  assert(ownerSession.channel==='OWNER'&&ownerSession.roles?.includes('OWNER'),403,'Akses tidak diizinkan.','FORBIDDEN');
  const currentPassword=String(input.currentPassword||'');
  const newPassword=String(input.newPassword||'');
  assert(newPassword.length>=10&&newPassword.length<=128,400,'Password baru harus 10-128 karakter.','PASSWORD_INVALID');
  assert(newPassword!==currentPassword,400,'Password baru harus berbeda dari password saat ini.','PASSWORD_UNCHANGED');
  const current=(await query(`SELECT password_hash FROM users WHERE id=$1 AND status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role_code='OWNER')`,[ownerSession.userId])).rows[0];
  assert(current&&await verifyPassword(currentPassword,current.password_hash),401,'Password saat ini tidak sesuai.','CURRENT_PASSWORD_INVALID');
  const passwordHash=await hashPassword(newPassword);
  const updated=await query(`UPDATE users SET password_hash=$1,updated_at=now() WHERE id=$2 AND status='ACTIVE' AND password_hash=$3 AND EXISTS(SELECT 1 FROM user_roles WHERE user_id=$2 AND role_code='OWNER') RETURNING id`,[passwordHash,ownerSession.userId,current.password_hash]);
  assert(updated.rows[0],409,'Password berubah bersamaan. Silakan coba kembali.','PASSWORD_CHANGE_CONFLICT');
  let revokedSessions=0;
  const currentKey=sessionKey('OWNER',ownerSession.token);
  for await (const batch of redis.scanIterator({MATCH:'session:owner:*',COUNT:100})) {
    for (const key of (Array.isArray(batch)?batch:[batch])) {
      if(key===currentKey)continue;
      const raw=await redis.get(key);
      if(!raw)continue;
      try{
        if(JSON.parse(raw).userId===ownerSession.userId){await redis.del(key);revokedSessions++;}
      }catch{}
    }
  }
  await audit({actorId:ownerSession.userId,actorRole:'OWNER',action:'OWNER_PASSWORD_CHANGED',targetType:'USER',targetId:ownerSession.userId,details:{revokedSessions},ip});
  return{changed:true,revokedSessions};
}
export async function acceptRules(userId){const {rows}=await query('UPDATE users SET rules_accepted_at=now(),updated_at=now() WHERE id=$1 RETURNING rules_accepted_at',[userId]);return rows[0].rules_accepted_at;}
export async function authenticateApiKey(request,scope) {
  const raw=String(request.headers['x-api-key']||String(request.headers.authorization||'').replace(/^Bearer\s+/i,'')).trim();
  assert(raw,401,'API key wajib disertakan.','API_KEY_REQUIRED'); const prefix=raw.slice(0,18); const hash=apiKeyHash(raw);
  const {rows}=await query(`SELECT * FROM api_keys WHERE key_prefix=$1 AND key_hash=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`,[prefix,hash]);
  const key=rows[0]; assert(key,401,'API key tidak valid.','API_KEY_INVALID'); assert((key.scopes||[]).includes(scope),403,'Scope API key tidak mencukupi.','API_SCOPE_FORBIDDEN');
  await query('UPDATE api_keys SET last_used_at=now() WHERE id=$1',[key.id]); return key;
}
