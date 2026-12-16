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
