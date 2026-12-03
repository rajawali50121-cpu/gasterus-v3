import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ownerJs = readFileSync(new URL('../../admin/public/owner-v2.js', import.meta.url), 'utf8');
const loginJs = readFileSync(new URL('../../admin/public/login.js', import.meta.url), 'utf8');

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
