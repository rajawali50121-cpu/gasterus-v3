import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const ownerJs = readFileSync(new URL('../../admin/public/owner-v2.js', import.meta.url), 'utf8');
const loginJs = readFileSync(new URL('../../admin/public/login.js', import.meta.url), 'utf8');
const ownerHtml = readFileSync(new URL('../../admin/public/owner-v2.html', import.meta.url), 'utf8');

test('OWNER login and panel use the same protected API prefix', () => {
  assert.match(loginJs, /const OWNER_API=['"]\/admin-api\/owner['"]/);
  assert.match(ownerJs, /const OWNER_API=['"]\/admin-api\/owner['"]/);
  assert.match(ownerJs, /fetch\(OWNER_API\+path/);
  assert.doesNotMatch(ownerJs, /fetch\(['"]\/api\/owner/);
});

test('expired OWNER sessions return to admin login, not the public homepage', () => {
  assert.match(ownerJs, /function bootstrapFailure\(e\)/);
  assert.match(ownerJs, /location\.replace\(['"]\/admin\/['"]\)/);
  assert.match(ownerJs, /catch\(bootstrapFailure\)/);
  assert.doesNotMatch(ownerJs, /catch\(\(\)=>location\.href=['"]\/['"]\)/);
});

test('login only opens the panel after a verified OWNER session round trip', () => {
  assert.match(loginJs, /async function readOwnerSession\(\)/);
  assert.match(loginJs, /data\?\.user\?\.roles\?\.includes\('OWNER'\)/);
  assert.match(loginJs, /const session=await readOwnerSession\(\)/);
  assert.doesNotMatch(loginJs, /then\(r=>\{if\(r\.ok\)location\.replace/);
});

test('OWNER panel validates the role and bounds API requests', () => {
  assert.match(ownerJs, /AbortSignal\.timeout\(12000\)/);
  assert.match(ownerJs, /x\?\.user\?\.roles\?\.includes\('OWNER'\)/);
  assert.match(ownerJs, /function redirectToLogin\(\)/);
  assert.match(ownerHtml, /id="sessionStatus"/);
});

test('admin login and dashboard scripts remain valid JavaScript', () => {
  assert.doesNotThrow(() => new Script(loginJs));
  assert.doesNotThrow(() => new Script(ownerJs));
});
