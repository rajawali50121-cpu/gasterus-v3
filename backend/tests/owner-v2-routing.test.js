import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const ownerJs = readFileSync(new URL('../../admin/public/owner-v2.js', import.meta.url), 'utf8');
const loginJs = readFileSync(new URL('../../admin/public/login.js', import.meta.url), 'utf8');
const ownerHtml = readFileSync(new URL('../../admin/public/owner-v2.html', import.meta.url), 'utf8');
const loginHtml = readFileSync(new URL('../../admin/public/index.html', import.meta.url), 'utf8');
const mfaHtml = readFileSync(new URL('../../admin/public/mfa-enroll.html', import.meta.url), 'utf8');
const mfaJs = readFileSync(new URL('../../admin/public/mfa-enroll.js', import.meta.url), 'utf8');
const authJs = readFileSync(new URL('../src/auth.js', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');

test('OWNER login and panel use the same protected API prefix', () => {
  assert.match(loginJs, /const OWNER_API=['"]\/admin-api\/owner['"]/);
  assert.match(ownerJs, /const OWNER_API=['"]\/admin-api\/owner['"]/);
  assert.match(ownerJs, /fetch\(OWNER_API\+path/);
  assert.doesNotMatch(ownerJs, /fetch\(['"]\/api\/owner/);
});

test('login never auto-redirects to dashboard merely because /me returns 200', () => {
  assert.match(loginJs, /readOwnerSession\(\)\.then\(session=>\{/);
  assert.match(loginJs, /existingSession\.hidden=!session/);
  assert.doesNotMatch(loginJs, /readOwnerSession\(\)\.then\(session=>\{if\(session\)openPanel\(\)/);
  assert.match(loginHtml, /id="existingSession"/);
});

test('dashboard never auto-redirects on session or data API 401', () => {
  assert.match(ownerJs, /function bootstrapFailure\(e\)\{errorPanel/);
  assert.match(ownerJs, /function fail\(e\)\{errorPanel/);
  assert.doesNotMatch(ownerJs, /redirectToLogin/);
  assert.doesNotMatch(ownerJs, /location\.replace\(['"]\/admin\//);
  assert.match(ownerJs, /e\.path=path/);
  assert.match(ownerJs, /Endpoint: /);
});

test('dashboard validates OWNER session and API requests remain bounded', () => {
  assert.match(ownerJs, /AbortSignal\.timeout\(12000\)/);
  assert.match(ownerJs, /x\?\.user\?\.roles\?\.includes\('OWNER'\)/);
  assert.match(ownerJs, /OWNER SESSION VERIFIED · MEMUAT DATA/);
  assert.match(ownerHtml, /id="sessionStatus"/);
});

test('OWNER sliding idle timeout refreshes the browser cookie with Redis TTL', () => {
  assert.match(authJs, /request\.ownerSessionRefreshCookie=sessionCookie\('OWNER',token,config\.ownerSessionTtl\)/);
  assert.match(authJs, /redis\.expire\(key,config\.ownerSessionTtl\)/);
  assert.match(appJs, /req\.ownerSessionRefreshCookie&&!res\.hasHeader\('set-cookie'\)/);
  assert.match(appJs, /res\.setHeader\('set-cookie',req\.ownerSessionRefreshCookie\)/);
});


test('OWNER TOTP enrollment, login verification, recovery, and fail-closed route gating are wired',()=>{
  assert.match(authJs,/if\(user\.mfa_enabled===true\)/);
  assert.match(authJs,/verifyTotp\(payload\.secret,input\.totpCode\)/);
  assert.match(authJs,/consumeOwnerRecoveryCode\(user\.id,input\.recoveryCode\)/);
  assert.match(authJs,/OWNER_MFA_ENROLLED/);
  assert.match(authJs,/mfaVerified:user\.mfa_enabled===true&&!mfaRecoveryRequired/);
  assert.match(authJs,/encryptSecret\(secret\)/);
  assert.match(appJs,/s\.mfaVerified===true/);
  assert.match(appJs,/OWNER_MFA_ENROLLMENT_REQUIRED/);
  assert.match(appJs,/startOwnerMfaEnrollment/);
  assert.match(appJs,/confirmOwnerMfaEnrollment/);
  assert.match(loginHtml,/id="totpCode"/);
  assert.match(loginHtml,/id="recoveryCode"/);
  assert.match(loginJs,/mfaRecoveryRequired===true/);
  assert.match(mfaHtml,/id="secretValue"/);
  assert.match(mfaHtml,/id="recoveryCodes"/);
  assert.match(mfaJs,/x-csrf-token/);
  assert.match(mfaJs,/recoveryCodes\.replaceChildren\(\)/);
  assert.doesNotMatch(mfaJs,/localStorage/);
});

test('admin login and dashboard scripts remain valid JavaScript', () => {
  assert.doesNotThrow(() => new Script(loginJs));
  assert.doesNotThrow(() => new Script(mfaJs));
  assert.doesNotThrow(() => new Script(ownerJs));
});
