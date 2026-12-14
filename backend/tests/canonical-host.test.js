import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const worker = readFileSync(resolve(import.meta.dirname, '..', '..', 'frontend', '_worker.js'), 'utf8');

test('Cloudflare Pages uses Railway as the backend and no longer references the legacy domain', () => {
  assert.match(
    worker,
    /const DEFAULT_BACKEND = 'https:\/\/gasterus-v3-production-04a73877\.up\.railway\.app'/,
    'backend fallback must point to the Railway service domain'
  );
  assert.doesNotMatch(worker, /gasterus\.fun/i, 'Pages Worker must not use the legacy Hostinger domain');
});

test('member-api requests are proxied to Railway before static assets are served', () => {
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
