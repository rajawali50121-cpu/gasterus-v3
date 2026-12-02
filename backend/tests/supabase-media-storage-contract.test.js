import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/app.js');
const adminServer = read('../../admin/server.js');
const adminApi = read('../../admin/public/api.js');
const contentPage = read('../../admin/public/content.html');
const edgeFunction = read('../../supabase/functions/gasterus-media-upload/index.ts');

test('CMS media authorization remains behind OWNER permission, CSRF, and rate limits', () => {
  assert.match(app, /\/api\\\/owner\\\/media\\\/authorize/);
  const route = app.slice(app.indexOf("media\\\/authorize"));
  assert.match(route, /ownerSession\(req,'content:write'\)/);
  assert.match(route, /requireCsrf\(req,st\)/);
  assert.match(route, /rateLimit\(req,'owner-media-upload',30,3600\)/);
});

test('admin media proxy requires the OWNER cookie and CSRF token and caps the body', () => {
  assert.match(adminServer, /MAX_MEDIA_REQUEST_BYTES = 1_900_000/);
  assert.match(adminServer, /request\.headers\.cookie/);
  assert.match(adminServer, /request\.headers\['x-csrf-token'\]/);
  assert.match(adminServer, /functions\/v1\/gasterus-media-upload/);
  assert.match(adminServer, /api\/supabase\/media-upload/);
  assert.doesNotMatch(adminServer, /SUPABASE_SECRET_KEYS|SUPABASE_SERVICE_ROLE_KEY/);
});

test('CMS uploads use multipart and do not convert selected files into base64 database payloads', () => {
  assert.match(adminApi, /async function upload\(url, formData\)/);
  assert.match(adminApi, /credentials:'same-origin'/);
  assert.match(contentPage, /ASEAN_API\.upload\('\/admin-api\/supabase\/media-upload'/);
  assert.match(contentPage, /selectedBannerFile/);
  assert.match(contentPage, /selectedPromoFile/);
  assert.doesNotMatch(contentPage, /new FileReader\(\)/);
});

test('edge storage function checks GASTERUS OWNER auth, file signatures, limits, and server-only key', () => {
  assert.match(edgeFunction, /SUPABASE_SECRET_KEYS/);
  assert.match(edgeFunction, /admin-api\/owner\/media\/authorize/);
  assert.match(edgeFunction, /matchesImageSignature/);
  assert.match(edgeFunction, /MAX_FILE_BYTES = 1_800_000/);
  assert.match(edgeFunction, /public: true/);
  assert.match(edgeFunction, /STORAGE_UPLOAD_FAILED/);
  assert.doesNotMatch(edgeFunction, /Access-Control-Allow-Origin.*\*/i);
});
