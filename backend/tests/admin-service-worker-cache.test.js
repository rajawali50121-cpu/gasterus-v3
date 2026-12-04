import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const worker = readFileSync(new URL('../../frontend/sw.js', import.meta.url), 'utf8');

test('admin UI and OWNER auth API always bypass service-worker caches', () => {
  assert.match(worker, /function isPrivateAdminPath\(pathname\)/);
  assert.match(worker, /pathname === '\/admin' \|\| pathname\.startsWith\('\/admin\/'\)/);
  assert.match(worker, /pathname === '\/admin-api' \|\| pathname\.startsWith\('\/admin-api\/'\)/);
  assert.match(worker, /pathname\.startsWith\('\/cc-'\)/);

  const bypass = worker.indexOf('if (isPrivateAdminPath(url.pathname))');
  const documentCache = worker.indexOf('// HTML pages: network first');
  const staticCache = worker.indexOf('// Static assets: cache first');
  assert.ok(bypass >= 0, 'admin network-only bypass must exist');
  assert.ok(documentCache > bypass, 'admin bypass must run before HTML caching');
  assert.ok(staticCache > bypass, 'admin bypass must run before static Cache First');
});

test('service worker cache version changes to retire previously cached OWNER sessions', () => {
  assert.match(worker, /gasterus-v3-cache-v16-admin-auth-no-cache/);
});
