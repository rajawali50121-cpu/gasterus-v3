import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ownerJs = readFileSync(new URL('../../admin/public/owner-v2.js', import.meta.url), 'utf8');
const ownerHtml = readFileSync(new URL('../../admin/public/owner-v2.html', import.meta.url), 'utf8');

test('OWNER panel uses the protected admin API prefix and returns expired sessions to admin login', () => {
  assert.match(ownerJs, /const OWNER_API=['"]\/admin-api\/owner['"]/);
  assert.match(ownerJs, /fetch\(OWNER_API\+path/);
  assert.match(ownerJs, /location\.replace\(['"]\/admin\/['"]\)/);
  assert.doesNotMatch(ownerJs, /fetch\(['"]\/api\/owner/);
});

test('OWNER panel exposes sportsbook result review queue and only acknowledges settled tickets', () => {
  assert.match(ownerHtml, /data-page="sportsbook-reviews"/);
  assert.match(ownerJs, /loadSportsbookReviews/);
  assert.match(ownerJs, /result-reviews/);
  assert.match(ownerJs, /r\.status==='OPEN'/);
  assert.match(ownerJs, /financiallyReconciled:true/);
});
