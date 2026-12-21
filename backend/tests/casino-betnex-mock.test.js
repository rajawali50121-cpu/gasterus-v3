import test from 'node:test';
import assert from 'node:assert/strict';
import { requireCsrf } from '../src/auth.js';
import { betnexMockGames, betnexMockProviders, BETNEX_MOCK_HTML, BETNEX_MOCK_CLIENT_JS, createBetnexMockLaunchToken, verifyBetnexMockLaunchToken } from '../src/betnex-mock-simulator.js';
test('Betnex mock provider and game catalog are deterministic and isolated', () => {
  assert.deepEqual(betnexMockProviders().map(item => item.code), ['SPRIBE','PGSOFT','PRAGMATIC','EVOLUTION']);
  const games = betnexMockGames('pgsoft');
  assert.equal(games.length, 2);
  assert.ok(games.every(item => item.provider === 'PGSOFT' && item.status === 1));
});
test('mock simulator HTML loads a same-origin external script', () => {
  assert.match(BETNEX_MOCK_HTML, /src="\/api\/member\/casino\/mock\/simulator\.js"/);
  assert.match(BETNEX_MOCK_HTML, /id="retry"/);
});
test('simulator callback forwards the authenticated session and CSRF token', () => {
  assert.match(BETNEX_MOCK_CLIENT_JS, /localStorage\.getItem\('gasterus_token'\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /localStorage\.getItem\('gasterus_csrf'\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /headers\.authorization = 'Bearer ' \+ sessionToken/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /headers\['x-csrf-token'\] = csrfToken/);
});

test('simulator client retries the exact previous serial and sends refund as a negative bet', () => {
  assert.match(BETNEX_MOCK_CLIENT_JS, /serial_number:newId\('SERIAL'\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /post\(lastPayload\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /send\(-100,0\)/);
});

test('mock launch token is member-bound, signed and expires after 60 seconds', () => {
  const secret = 'mock-only-test-secret';
  const token = createBetnexMockLaunchToken('member-a', 'SPRIBE_DEMO', 'SPRIBE', secret, 1000);
  const valid = verifyBetnexMockLaunchToken(token, 'member-a', secret, 60999);
  assert.equal(valid.gameId, 'SPRIBE_DEMO');
  assert.equal(verifyBetnexMockLaunchToken(token, 'member-b', secret, 2000), null);
  assert.equal(verifyBetnexMockLaunchToken(token, 'member-a', 'wrong-secret', 2000), null);
  assert.equal(verifyBetnexMockLaunchToken(token, 'member-a', secret, 61001), null);
});

test('mock POST launch and callback require CSRF before any launch or wallet processing', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const appPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/app.js');
  const app = await readFile(appPath, 'utf8');

  const launchStart = app.indexOf("add('POST',/^\\/api\\/member\\/casino\\/mock\\/launch$/");
  const callbackStart = app.indexOf("add('POST',/^\\/api\\/member\\/casino\\/mock\\/callback$/");
  const nextRoute = app.indexOf("add('GET',/^\\/api\\/member\\/casino\\/providers$/", callbackStart);
  assert.ok(launchStart >= 0 && callbackStart > launchStart && nextRoute > callbackStart);

  const launchRoute = app.slice(launchStart, callbackStart);
  const callbackRoute = app.slice(callbackStart, nextRoute);
  for (const [name, source, downstream] of [
    ['launch', launchRoute, 'createBetnexMockLaunchToken'],
    ['callback', callbackRoute, 'processBetnexMockCallback']
  ]) {
    const guard = source.indexOf('betnexMockMember(req,{requireCsrfToken:true})');
    const operation = source.indexOf(downstream);
    assert.ok(guard >= 0, `${name} route must require the session CSRF token`);
    assert.ok(operation < 0 || guard < operation, `${name} CSRF must run before ${downstream}`);
  }

  // The route guard is before the wallet callback. A missing token therefore
  // rejects before the wallet processor can be invoked or mutate its balance.
  let balance = 2000;
  let walletCalls = 0;
  const processWallet = () => { walletCalls += 1; balance -= 100; };
  assert.throws(() => {
    requireCsrf({ headers: {} }, { csrf: 'expected-session-csrf' });
    processWallet();
  }, error => error?.code === 'CSRF_INVALID');
  assert.equal(walletCalls, 0);
  assert.equal(balance, 2000);
});
