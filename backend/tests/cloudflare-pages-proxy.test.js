import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../frontend/_worker.js';

const RAILWAY_BACKEND = 'https://gasterus-api.example.up.railway.app';

test('Cloudflare Pages proxies /member-api requests to the configured Railway gateway', async t => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/member-api/markets?limit=20'),
    {
      BACKEND_URL: RAILWAY_BACKEND,
      ASSETS: { fetch: async () => { throw new Error('member-api must be proxied'); } }
    }
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${RAILWAY_BACKEND}/member-api/markets?limit=20`);
  assert.equal(calls[0].init.method, 'GET');
});

test('Cloudflare Pages fails closed when BACKEND_URL is missing', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error('must not contact an implicit origin'); };

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/api/health/simple'),
    { ASSETS: { fetch: async () => { throw new Error('health must be proxied'); } } }
  );

  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'BACKEND_URL_NOT_CONFIGURED');
});

test('Cloudflare Pages rejects non-HTTPS production backend origins', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error('must not contact an insecure origin'); };

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/api/health/simple'),
    {
      BACKEND_URL: 'http://untrusted.example',
      ASSETS: { fetch: async () => { throw new Error('health must be proxied'); } }
    }
  );

  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'BACKEND_URL_NOT_CONFIGURED');
});

test('Cloudflare Pages never edge-caches a public-path response requested with member credentials', async t => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let matches = 0;
  let puts = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  });
  globalThis.caches = { default: {
    match: async () => { matches += 1; return null; },
    put: async () => { puts += 1; }
  } };
  globalThis.fetch = async () => new Response('{"ok":true}', {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' }
  });

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/api/public/markets', {
      headers: { authorization: 'Bearer test-token', cookie: 'member_session=test' }
    }),
    { BACKEND_URL: RAILWAY_BACKEND, ASSETS: { fetch: async () => new Response('asset') } }
  );

  assert.equal(response.status, 200);
  assert.equal(matches, 0);
  assert.equal(puts, 0);
});

test('Cloudflare Pages respects upstream private and no-store cache directives', async t => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let puts = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  });
  globalThis.caches = { default: {
    match: async () => null,
    put: async () => { puts += 1; }
  } };
  globalThis.fetch = async () => new Response('{"ok":true}', {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' }
  });

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/api/public/markets'),
    { BACKEND_URL: RAILWAY_BACKEND, ASSETS: { fetch: async () => new Response('asset') } }
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(puts, 0);
});


test('Cloudflare Pages forwards the sportsbook WebSocket upgrade to the configured backend', async t => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async request => {
    calls.push(request);
    return { status: 101, headers: new Headers(), webSocket: {} };
  };

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/ws/sportsbook?ticket=' + 'a'.repeat(48), {
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        origin: 'https://gasterus-v3.pages.dev',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13'
      }
    }),
    { BACKEND_URL: RAILWAY_BACKEND, ASSETS: { fetch: async () => { throw new Error('WebSocket must be proxied'); } } }
  );

  assert.equal(response.status, 101);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).origin, RAILWAY_BACKEND);
  assert.equal(new URL(calls[0].url).pathname, '/ws/sportsbook');
  assert.equal(calls[0].headers.get('upgrade'), 'websocket');
  assert.equal(calls[0].headers.get('origin'), 'https://gasterus-v3.pages.dev');
});
