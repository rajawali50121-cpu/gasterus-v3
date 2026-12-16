import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const worker = readFileSync(resolve(import.meta.dirname, '..', '..', 'frontend', '_worker.js'), 'utf8');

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
