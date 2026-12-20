import test from 'node:test';
import assert from 'node:assert/strict';
import { betnexMockGames, betnexMockProviders, BETNEX_MOCK_HTML, BETNEX_MOCK_CLIENT_JS } from '../src/betnex-mock-simulator.js';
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
test('simulator client retries the exact previous serial and sends refund as a negative bet', () => {
  assert.match(BETNEX_MOCK_CLIENT_JS, /serial_number:newId\('SERIAL'\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /post\(lastPayload\)/);
  assert.match(BETNEX_MOCK_CLIENT_JS, /send\(-100,0\)/);
});
