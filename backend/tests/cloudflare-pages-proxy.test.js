import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../frontend/_worker.js';

const RAILWAY_BACKEND = 'https://gasterus-v3-production-04a73877.up.railway.app';

test('Cloudflare Pages proxies /member-api requests to the Railway gateway', async t => {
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

test('Cloudflare Pages defaults to the Railway backend when BACKEND_URL is absent', async t => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{"status":"ok"}', { status: 200 });
  };

  const response = await worker.fetch(
    new Request('https://gasterus-v3.pages.dev/api/health/simple'),
    { ASSETS: { fetch: async () => { throw new Error('health must be proxied'); } } }
  );

  assert.equal(response.status, 200);
  assert.equal(calls[0].url, `${RAILWAY_BACKEND}/api/health/simple`);
});
