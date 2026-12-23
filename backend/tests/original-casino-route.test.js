import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
const read = path => readFileSync(resolve(root, path), 'utf8');

test('original casino feature is OFF by default and its spin route is protected', () => {
  const config = read('backend/src/config.js');
  const app = read('backend/src/app.js');
  assert.match(config, /originalCasinoEnabled:\s*bool\('GASTERUS_ORIGINAL_CASINO_ENABLED',\s*false\)/);
  const statusStart = app.indexOf("casino-original-status");
  assert.ok(statusStart >= 0, 'original slot status route is not registered');
  const statusRoute = app.slice(statusStart - 220, statusStart + 300);
  assert.match(statusRoute, /memberSession\(req\)/);
  assert.match(statusRoute, /config\.originalCasinoEnabled/);
  const routeStart = app.indexOf("casino-original-slot-spin");
  assert.ok(routeStart >= 0, 'original slot route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.match(route, /memberSession\(req\)/);
  assert.match(route, /requireCsrf\(req,s\)/);
  assert.match(route, /rateLimit\(req,'casino-original-slot-spin',20,60\)/);
  assert.match(route, /assert\(config\.originalCasinoEnabled,503/);
});

test('original slot engine has no wallet, ledger, or provider callback dependency', () => {
  const engine = read('backend/src/casino/original-slot-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.match(imports, /from 'node:crypto'/);
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('browser sends only stake and demo free-spin intent, never reel stops or symbols', () => {
  const browser = read('frontend/js/original-slot.js');
  assert.match(browser, /api\.post\('\/api\/member\/casino\/original\/slot\/spin'/);
  assert.match(browser, /betCredits,\s*freeSpin/);
  assert.doesNotMatch(browser, /stopPositions|reelStops|seed|grid:\s*/i);
});

test('original Plinko route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-plinko-drop");
  assert.ok(routeStart >= 0, 'original Plinko route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.match(route, /memberSession\\(req\\)/);
  assert.match(route, /requireCsrf\\(req,s\\)/);
  assert.match(route, /rateLimit\\(req,'casino-original-plinko-drop',20,60\\)/);
  assert.match(route, /assert\\(config\\.originalCasinoEnabled,503/);
});

test('Plinko engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-plinko-engine.js');
  const imports = engine.split('\\n').filter(line => line.startsWith('import ')).join('\\n');
  assert.match(imports, /from 'node:crypto'/);
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Plinko browser sends only demo stake and does not choose the path', () => {
  const browser = read('frontend/js/original-plinko.js');
  assert.match(browser, /api\\.post\\('\\/api\\/member\\/casino\\/original\\/plinko\\/drop'/);
  assert.match(browser, /betCredits/);
  assert.doesNotMatch(browser, /randomInt|Math\\.random|path:\\s*\\[/i);
});
