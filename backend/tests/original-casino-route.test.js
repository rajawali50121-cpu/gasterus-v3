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
  const statusRoute = app.slice(statusStart - 220, statusStart + 600);
  assert.match(statusRoute, /memberSession\(req\)/);
  assert.match(statusRoute, /originalCasinoEnabled:config\.originalCasinoEnabled/);
  assert.match(statusRoute, /getOriginalDemoSlotStatus\(member\.userId\)/);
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

test('browser sends stake and an idempotency key; the server owns free-spin mode', () => {
  const browser = read('frontend/js/original-slot.js');
  assert.match(browser, /api\.post\('\/api\/member\/casino\/original\/slot\/spin'/);
  assert.match(browser, /requestPayload\.betCredits = betCredits/);
  assert.match(browser, /idempotencyKey: state\.pendingIdempotencyKey/);
  assert.doesNotMatch(browser, /freeSpin\s*[,}]/);
  assert.doesNotMatch(browser, /stopPositions|reelStops|seed|grid:\s*/i);
});

test('original Plinko route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-plinko-drop");
  assert.ok(routeStart >= 0, 'original Plinko route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.match(route, /memberSession\(req\)/);
  assert.match(route, /requireCsrf\(req,s\)/);
  assert.match(route, /rateLimit\(req,'casino-original-plinko-drop',20,60\)/);
  assert.match(route, /assert\(config\.originalCasinoEnabled,503/);
});

test('Plinko engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-plinko-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.match(imports, /from 'node:crypto'/);
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Plinko browser sends only demo stake and does not choose the path', () => {
  const browser = read('frontend/js/original-plinko.js');
  assert.match(browser, /api\.post\('\/api\/member\/casino\/original\/plinko\/drop'/);
  assert.match(browser, /betCredits/);
  assert.doesNotMatch(browser, /randomInt|Math\.random|path:\s*\[/i);
});

test('Fishing route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-fishing-shot");
  assert.ok(routeStart >= 0, 'original Fishing route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.ok(route.includes('memberSession(req)'));
  assert.ok(route.includes('requireCsrf(req,s)'));
  assert.ok(route.includes("rateLimit(req,'casino-original-fishing-shot',20,60)"));
  assert.ok(route.includes('assert(config.originalCasinoEnabled,503'));
});

test('Fishing engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-fishing-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.ok(imports.includes("from 'node:crypto'"));
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Fishing browser submits only a demo stake and does not generate outcomes', () => {
  const browser = read('frontend/js/original-fishing.js');
  assert.ok(browser.includes("api.post('/api/member/casino/original/fishing/shot'"));
  assert.match(browser, /betCredits,\s*idempotencyKey/);
  assert.ok(!browser.includes('Math.random'));
});

test('Crash route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-crash-round");
  assert.ok(routeStart >= 0, 'original Crash route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.ok(route.includes('memberSession(req)'));
  assert.ok(route.includes('requireCsrf(req,s)'));
  assert.ok(route.includes("rateLimit(req,'casino-original-crash-round',20,60)"));
  assert.ok(route.includes('assert(config.originalCasinoEnabled,503'));
});

test('Crash engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-crash-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.ok(imports.includes("from 'node:crypto'"));
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Crash browser sends stake and cashout target but does not determine the crash point', () => {
  const browser = read('frontend/js/original-crash.js');
  assert.ok(browser.includes("api.post('/api/member/casino/original/crash/round'"));
  assert.ok(browser.includes('betCredits, cashoutX100'));
  assert.ok(!browser.includes('Math.random'));
});

test('Baccarat route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-baccarat-round");
  assert.ok(routeStart >= 0, 'original Baccarat route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.ok(route.includes('memberSession(req)'));
  assert.ok(route.includes('requireCsrf(req,s)'));
  assert.ok(route.includes("rateLimit(req,'casino-original-baccarat-round',20,60)"));
  assert.ok(route.includes('assert(config.originalCasinoEnabled,503'));
});

test('Baccarat engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-baccarat-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.ok(imports.includes("from 'node:crypto'"));
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Baccarat browser sends only stake and bet side, never a card deck', () => {
  const browser = read('frontend/js/original-baccarat.js');
  assert.ok(browser.includes("api.post('/api/member/casino/original/baccarat/round'"));
  assert.ok(browser.includes('betCredits, betSide'));
  assert.ok(!browser.includes('Math.random'));
});

test('Roulette route is authenticated, CSRF-protected, rate-limited and demo-flag gated', () => {
  const app = read('backend/src/app.js');
  const routeStart = app.indexOf("casino-original-roulette-spin");
  assert.ok(routeStart >= 0, 'original Roulette route is not registered');
  const route = app.slice(routeStart - 320, routeStart + 500);
  assert.ok(route.includes('memberSession(req)'));
  assert.ok(route.includes('requireCsrf(req,s)'));
  assert.ok(route.includes("rateLimit(req,'casino-original-roulette-spin',20,60)"));
  assert.ok(route.includes('assert(config.originalCasinoEnabled,503'));
});

test('Roulette engine uses cryptographic randomness and has no wallet dependency', () => {
  const engine = read('backend/src/casino/original-roulette-engine.js');
  const imports = engine.split('\n').filter(line => line.startsWith('import ')).join('\n');
  assert.ok(imports.includes("from 'node:crypto'"));
  assert.doesNotMatch(imports, /postTransfer|memberAccount|ledger|casino-wallet|Betnex/i);
});

test('Roulette browser submits bet choices but does not select the winning number', () => {
  const browser = read('frontend/js/original-roulette.js');
  assert.ok(browser.includes("api.post('/api/member/casino/original/roulette/spin'"));
  assert.ok(browser.includes('betCredits, betType, selection'));
  assert.ok(!browser.includes('Math.random'));
});
