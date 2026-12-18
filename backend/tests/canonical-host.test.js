import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pagesWorker from '../../frontend/_worker.js';

const worker = readFileSync(resolve(import.meta.dirname, '..', '..', 'frontend', '_worker.js'), 'utf8');
const apiClient = readFileSync(resolve(import.meta.dirname, '..', '..', 'frontend', 'js', 'api.js'), 'utf8');

test('Cloudflare Pages requires an explicit backend origin and has no legacy production fallback', () => {
  assert.match(worker, /env\?\.BACKEND_URL/);
  assert.match(worker, /BACKEND_URL_NOT_CONFIGURED/);
  assert.match(worker, /parsed\.protocol !== 'https:'/);
  assert.doesNotMatch(worker, /gasterus-v3-production-04a73877\.up\.railway\.app/i);
  assert.doesNotMatch(worker, /gasterus\.fun/i);
});

test('member-api requests are proxied to the configured Railway origin before static assets are served', () => {
  assert.match(
    worker,
    /pathname === '\/member-api' \|\| pathname\.startsWith\('\/member-api\/'\)/,
    'member-api route must be included in the proxy allowlist'
  );
  const proxyCheckAt = worker.indexOf('if (!shouldProxyToBackend(url.pathname, env))');
  const assetAt = worker.indexOf('env.ASSETS.fetch(request)');
  assert.ok(proxyCheckAt > 0, 'proxy route check must exist');
  assert.ok(assetAt > proxyCheckAt, 'static assets must only be served after proxy routing is checked');
});

async function capturePagesProxyRequest(pathname, { env = {}, suppliedSecret } = {}) {
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (input, init = {}) => {
    captured = {
      url: String(input),
      headers: new Headers(init.headers)
    };
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  try {
    const headers = { 'content-type': 'application/json' };
    if (suppliedSecret) headers['x-internal-proxy-secret'] = suppliedSecret;
    const request = new Request(`https://gasterus-v3.pages.dev${pathname}`, {
      method: 'POST',
      headers,
      body: '{}'
    });
    const response = await pagesWorker.fetch(request, {
      BACKEND_URL: 'https://gasterus-api-staging.up.railway.app',
      ASSETS: { fetch: async () => new Response('asset') },
      ...env
    });
    assert.equal(response.status, 200);
    return captured;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('Pages preview uses same-origin API routing instead of bypassing the server-side proxy', () => {
  assert.equal(apiClient.includes('https://gasterus-api-staging.up.railway.app'), false);
  assert.ok(apiClient.includes("window.GASTERUS_API_BASE = '/api'"));
});

test('Pages proxy injects the member secret and overwrites any browser-supplied value', async () => {
  const captured = await capturePagesProxyRequest('/api/member/login', {
    env: { MEMBER_PROXY_SECRET: 'member-secret-for-test' },
    suppliedSecret: 'attacker-controlled-value'
  });
  assert.equal(captured.url, 'https://gasterus-api-staging.up.railway.app/api/member/login');
  assert.equal(captured.headers.get('x-internal-proxy-secret'), 'member-secret-for-test');
});

test('Pages proxy injects the OWNER secret on owner routes', async () => {
  const captured = await capturePagesProxyRequest('/api/owner/login', {
    env: { ADMIN_PROXY_SECRET: 'admin-secret-for-test' }
  });
  assert.equal(captured.headers.get('x-internal-proxy-secret'), 'admin-secret-for-test');
});

test('Pages proxy strips browser-supplied internal secrets from public routes', async () => {
  const captured = await capturePagesProxyRequest('/api/public/sportsbook/v2/events', {
    suppliedSecret: 'attacker-controlled-value'
  });
  assert.equal(captured.headers.get('x-internal-proxy-secret'), null);
});

test('Pages proxy fails closed when a protected route secret is not configured', async () => {
  const captured = await capturePagesProxyRequest('/api/member/login', {
    suppliedSecret: 'attacker-controlled-value'
  });
  assert.equal(captured.headers.get('x-internal-proxy-secret'), null);
});
