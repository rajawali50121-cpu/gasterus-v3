// Cloudflare Pages Advanced Mode (_worker.js): static frontend + API reverse proxy.
// Configure BACKEND_URL as a Pages environment variable for Preview and Production.
// No Railway hostname is hard-coded: a missing/invalid binding fails closed.

const PUBLIC_EDGE_CACHE_TTL_SECONDS = {
  '/api/public/markets': 15,
  '/api/public/bank-status': 30,
};

const HOP_BY_HOP = new Set([
  'host', 'cf-ray', 'cf-visitor', 'cdn-loop',
  'cf-worker', 'x-forwarded-proto', 'x-forwarded-host',
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
]);

function shouldProxyToBackend(pathname, env) {
  if (pathname === '/ws/sportsbook') return true;
  if (pathname.startsWith('/api/')) return true;
  if (pathname === '/member-api' || pathname.startsWith('/member-api/')) return true;
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  if (pathname === '/admin-api' || pathname.startsWith('/admin-api/')) return true;
  if (pathname.startsWith('/cc-')) return true;
  const customPrefix = env?.ADMIN_PATH_PREFIX;
  if (customPrefix && (pathname === customPrefix || pathname.startsWith(customPrefix + '/'))) return true;
  return false;
}

function resolveInternalProxySecret(pathname, env) {
  const isMemberPath =
    pathname === '/api/member' || pathname.startsWith('/api/member/') ||
    pathname === '/member-api' || pathname.startsWith('/member-api/');
  if (isMemberPath) return env?.MEMBER_PROXY_SECRET;

  let customAdminPrefix = String(env?.ADMIN_PATH_PREFIX || '').trim();
  while (customAdminPrefix.endsWith('/')) {
    customAdminPrefix = customAdminPrefix.slice(0, -1);
  }
  const isAdminPath =
    pathname === '/api/owner' || pathname.startsWith('/api/owner/') ||
    pathname === '/admin-api' || pathname.startsWith('/admin-api/') ||
    pathname === '/admin' || pathname.startsWith('/admin/') ||
    Boolean(customAdminPrefix && (
      pathname === customAdminPrefix || pathname.startsWith(customAdminPrefix + '/')
    ));
  if (isAdminPath) return env?.ADMIN_PROXY_SECRET;

  return null;
}

function resolveBackendOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const local = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if ((!local && parsed.protocol !== 'https:') || (local && !['http:', 'https:'].includes(parsed.protocol))) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function unavailable(code, message) {
  return new Response(JSON.stringify({ ok: false, error: code, message }), {
    status: 503,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '10',
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!shouldProxyToBackend(url.pathname, env)) {
      return env.ASSETS.fetch(request);
    }

    const backendOrigin = resolveBackendOrigin(env?.BACKEND_URL);
    if (!backendOrigin) {
      return unavailable('BACKEND_URL_NOT_CONFIGURED', 'Backend origin is not configured for this Cloudflare environment.');
    }

    const hasPrivateRequestContext = request.headers.has('authorization') || request.headers.has('cookie');
    const edgeTtlSeconds = request.method === 'GET' && !hasPrivateRequestContext
      ? PUBLIC_EDGE_CACHE_TTL_SECONDS[url.pathname] || 0
      : 0;
    if (edgeTtlSeconds) {
      try {
        const hit = await caches.default.match(new Request(url.toString()));
        if (hit) {
          const hitHeaders = new Headers(hit.headers);
          hitHeaders.set('x-gasterus-edge', 'HIT');
          return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers: hitHeaders });
        }
      } catch { /* Cache unavailable: continue to origin. */ }
    }

    const isSportsbookWebSocket = url.pathname === '/ws/sportsbook' &&
      String(request.headers.get('upgrade') || '').toLowerCase() === 'websocket';
    const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for');
    if (isSportsbookWebSocket) {
      const wsHeaders = new Headers(request.headers);
      wsHeaders.set('x-forwarded-proto', 'https');
      wsHeaders.set('x-forwarded-host', url.hostname);
      if (clientIp) {
        wsHeaders.set('cf-connecting-ip', clientIp);
        wsHeaders.set('x-forwarded-for', clientIp);
      }
      try {
        const upstreamRequest = new Request(backendOrigin + url.pathname + url.search, request);
        const forwardedRequest = new Request(upstreamRequest, { headers: wsHeaders });
        return await fetch(forwardedRequest);
      } catch {
        return unavailable('BACKEND_UNAVAILABLE', 'Realtime sportsbook is temporarily unavailable.');
      }
    }
    const headers = new Headers(request.headers);
    for (const header of HOP_BY_HOP) headers.delete(header);
    // Never trust a proxy-secret header supplied by the browser. The Pages
    // environment injects the correct channel secret only on protected routes.
    headers.delete('x-internal-proxy-secret');
    const internalProxySecret = resolveInternalProxySecret(url.pathname, env);
    if (typeof internalProxySecret === 'string' && internalProxySecret.trim()) {
      headers.set('x-internal-proxy-secret', internalProxySecret.trim());
    }
    headers.set('x-forwarded-proto', 'https');
    headers.set('x-forwarded-host', url.hostname);
    if (clientIp) {
      headers.set('cf-connecting-ip', clientIp);
      headers.set('x-forwarded-for', clientIp);
    }

    let upstream;
    try {
      upstream = await fetch(backendOrigin + url.pathname + url.search, {
        method: request.method,
        headers,
        body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : request.body,
        redirect: 'manual',
      });
    } catch {
      return unavailable('BACKEND_UNAVAILABLE', 'Backend is temporarily unavailable. Retry shortly.');
    }

    const out = new Headers(upstream.headers);
    out.delete('content-encoding');
    out.delete('content-length');
    out.delete('transfer-encoding');

    const location = out.get('location');
    if (location && location.startsWith(backendOrigin)) {
      out.set('location', location.replace(backendOrigin, ''));
    }

    if (edgeTtlSeconds && upstream.status === 200) {
      const upstreamCacheControl = String(upstream.headers.get('cache-control') || '').toLowerCase();
      const vary = String(upstream.headers.get('vary') || '').toLowerCase().split(',').map(value => value.trim());
      const mayCache = !upstream.headers.has('set-cookie') &&
        !/\b(private|no-store|no-cache)\b/.test(upstreamCacheControl) &&
        !vary.includes('cookie');
      if (mayCache) {
        out.set('cache-control', `public, max-age=${edgeTtlSeconds}`);
        out.set('x-gasterus-edge', 'MISS');
        const cacheable = new Response(upstream.body, { status: upstream.status, headers: out });
        try {
          await caches.default.put(new Request(url.toString()), cacheable.clone());
        } catch { /* Cache write failure must not fail the request. */ }
        return cacheable;
      }
    }

    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
