import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
const read = path => readFileSync(resolve(root, path), 'utf8');

test('demo round schema is mode-locked, idempotent and append-only including truncate', () => {
  const sql = read('backend/migrations/077_casino_original_demo_persistence.sql');
  assert.match(sql, /CONSTRAINT chk_demo_mode CHECK \(mode = 'DEMO'\)/);
  assert.match(sql, /UNIQUE \(member_id, idempotency_key\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public\.casino_original_demo_rounds/);
  assert.match(sql, /BEFORE TRUNCATE ON public\.casino_original_demo_rounds/);
  assert.match(sql, /REVOKE ALL ON public\.casino_original_demo_rounds, public\.casino_original_demo_free_spins FROM PUBLIC/);
});

test('free-spin grants constrain remaining balance and only permit one-at-a-time consumption', () => {
  const sql = read('backend/migrations/077_casino_original_demo_persistence.sql');
  assert.match(sql, /CHECK \(remaining_spins >= 0 AND remaining_spins <= granted_spins\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public\.casino_original_demo_free_spins/);
  assert.match(sql, /BEFORE INSERT ON public\.casino_original_demo_free_spins/);
  assert.match(sql, /source_round\.bet_credits <> NEW\.bet_credits/);
  assert.match(sql, /NEW\.remaining_spins <> OLD\.remaining_spins - 1/);
  assert.match(sql, /expires_at TIMESTAMPTZ NOT NULL DEFAULT \(now\(\) \+ interval '7 days'\)/);
  assert.match(sql, /BEFORE TRUNCATE ON public\.casino_original_demo_free_spins/);
});

test('slot service locks idempotency and the earliest unexpired free-spin grant transactionally', () => {
  const service = read('backend/src/casino/original-demo-service.js');
  assert.match(service, /pg_advisory_xact_lock/);
  assert.match(service, /casino-original-demo:/);
  assert.match(service, /export async function createOriginalDemoRound/);
  assert.match(service, /prior\.rows\[0\]\.game_code === gameCode/);
  assert.match(service, /ORDER BY expires_at ASC NULLS LAST, id ASC[\s\S]*FOR UPDATE/);
  assert.match(service, /expires_at > now\(\)/);
  assert.match(service, /now\(\) \+ interval '7 days'/);
  assert.match(service, /SET remaining_spins = remaining_spins - 1/);
  assert.match(service, /INSERT INTO public\.casino_original_demo_rounds/);
  assert.match(service, /INSERT INTO public\.casino_original_demo_free_spins/);
  assert.match(service, /return tx\(async client/);
  const imports = service.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.doesNotMatch(imports, /postTransfer|ledger|casino-wallet|Betnex/i);
});

test('casino lobby hides original game links until authenticated status confirms the feature flag', () => {
  const html = read('frontend/casino.html');
  const script = read('frontend/js/casino.js');
  assert.match(html, /id="original-casino-links" hidden/);
  assert.match(script, /api\.get\('\/api\/member\/casino\/original\/status'\)/);
  assert.match(script, /status\?\.originalCasinoEnabled !== true/);
  assert.match(script, /links\.hidden = true/);
});


test('all six original game routes persist idempotent server-generated demo results', () => {
  const app = read('backend/src/app.js');
  const browserFiles = [
    'frontend/js/original-slot.js',
    'frontend/js/original-plinko.js',
    'frontend/js/original-fishing.js',
    'frontend/js/original-crash.js',
    'frontend/js/original-baccarat.js',
    'frontend/js/original-roulette.js'
  ];
  for (const path of browserFiles) {
    const browser = read(path);
    assert.match(browser, /idempotencyKey/);
    assert.match(browser, /crypto\.randomUUID\(\)/);
  }
  for (const gameCode of [
    'GASTERUS_FORTUNE',
    'GASTERUS_PLINKO',
    'GASTERUS_FISHING',
    'GASTERUS_CRASH',
    'GASTERUS_BACCARAT',
    'GASTERUS_ROULETTE'
  ]) {
    if (gameCode === 'GASTERUS_FORTUNE') {
      assert.match(app, /createOriginalDemoSlotRound/);
    } else {
      assert.ok(app.includes(`gameCode:'${gameCode}'`), gameCode + ' route is not persisted');
    }
  }
});
