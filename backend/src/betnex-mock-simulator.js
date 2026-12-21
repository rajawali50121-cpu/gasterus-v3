import { createHmac, timingSafeEqual } from 'node:crypto';
const clean = (value, max = 80) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, max);
export function betnexMockProviders() {
  return ['SPRIBE', 'PGSOFT', 'PRAGMATIC', 'EVOLUTION'].map(code => ({ code, name: code, status: 1 }));
}
export function betnexMockGames(provider = 'SPRIBE') {
  const code = clean(provider, 40).toUpperCase() || 'SPRIBE';
  return [
    { id: `${code}_DEMO_CRASH`, name: `${code} Demo Crash`, img: '', type: 'crash', provider: code, status: 1 },
    { id: `${code}_DEMO_SLOT`, name: `${code} Demo Slot`, img: '', type: 'slot', provider: code, status: 1 }
  ];
}

export function createBetnexMockLaunchToken(memberId, gameId, provider, secret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    memberId: String(memberId),
    gameId: clean(gameId, 80),
    provider: clean(provider, 40).toUpperCase() || 'SPRIBE',
    expiresAt: now + 60_000
  })).toString('base64url');
  const signature = createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return payload + '.' + signature;
}
export function verifyBetnexMockLaunchToken(token, memberId, secret, now = Date.now()) {
  try {
    const [payload, suppliedSignature, extra] = String(token || '').split('.');
    if (!payload || !suppliedSignature || extra !== undefined) return null;
    const expected = createHmac('sha256', String(secret)).update(payload).digest();
    const supplied = Buffer.from(suppliedSignature, 'base64url');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.memberId !== String(memberId) || !Number.isFinite(data.expiresAt) || data.expiresAt < now) return null;
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(data.gameId) || !/^[A-Z0-9_-]{1,40}$/.test(data.provider)) return null;
    return data;
  } catch { return null; }
}

export const BETNEX_MOCK_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GASTERUS Betnex Mock Simulator</title>
<style>:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#10151d;color:#e8edf5}body{max-width:760px;margin:24px auto;padding:20px}main{border:1px solid #344154;border-radius:14px;padding:20px;background:#182231}h1{font-size:1.35rem;margin-top:0}.muted{color:#a8b5c7}.row{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}button{border:0;border-radius:8px;padding:11px 14px;background:#315d91;color:white;font-weight:650;cursor:pointer}button.secondary{background:#475569}button.warn{background:#a45a18}input{background:#0c121a;color:#fff;border:1px solid #53657c;border-radius:6px;padding:9px;max-width:100%}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#090d13;border-radius:8px;padding:12px;min-height:90px}</style></head>
<body><main><h1>Betnex Seamless Wallet — Mock Simulator</h1><p class="muted">Akun pengujian casino saja. Transaksi masuk ke ledger casino GASTERUS staging/development.</p><p>Game: <strong id="game">-</strong></p><p>Saldo terakhir: <strong id="balance">belum ada callback</strong></p><div class="row"><label>Game round <input id="round" autocomplete="off"></label><button class="secondary" id="new-round">Round baru</button></div><div class="row"><button id="bet">Bet 100</button><button id="win">Win 250</button><button id="refund">Refund bet 100</button><button class="warn" id="retry">Kirim retry / duplicate serial</button></div><pre id="log" aria-live="polite">Siap. Jalankan Bet untuk memulai ronde.</pre></main><script src="/api/member/casino/mock/simulator.js" defer></script></body></html>`;
export const BETNEX_MOCK_CLIENT_JS = `(() => {
  const params = new URLSearchParams(location.search);
  const gameId = params.get('gameId') || 'SPRIBE_DEMO_CRASH';
  const provider = params.get('provider') || 'SPRIBE';
  const roundInput = document.getElementById('round');
  const log = document.getElementById('log');
  const balance = document.getElementById('balance');
  const game = document.getElementById('game');
  let lastPayload = null;
  const sessionToken = localStorage.getItem('gasterus_token') || '';
  const csrfToken = localStorage.getItem('gasterus_csrf') || '';
  const newId = prefix => prefix + '_' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '_' + Math.random().toString(16).slice(2));
  game.textContent = provider + ' / ' + gameId;
  roundInput.value = newId('ROUND');
  async function post(payload) {
    log.textContent = 'Mengirim callback...';
    try {
      const headers = {'content-type':'application/json'};
      if (sessionToken) headers.authorization = 'Bearer ' + sessionToken;
      if (csrfToken) headers['x-csrf-token'] = csrfToken;
      const response = await fetch('/api/member/casino/mock/callback', { method:'POST', credentials:'same-origin', headers, body:JSON.stringify(payload) });
      const result = await response.json();
      if (typeof result.money === 'number') balance.textContent = new Intl.NumberFormat('id-ID').format(result.money) + ' IDR';
      log.textContent = 'HTTP ' + response.status + '\\n' + JSON.stringify({request:payload,response:result},null,2);
    } catch (error) { log.textContent = 'Request gagal: ' + String(error && error.message || error); }
  }
  function send(bet, win) {
    const payload = { game_uid:gameId, game_round:roundInput.value.trim(), serial_number:newId('SERIAL'), bet_amount:bet, win_amount:win };
    lastPayload = payload;
    void post(payload);
  }
  document.getElementById('bet').addEventListener('click', () => send(100,0));
  document.getElementById('win').addEventListener('click', () => send(0,250));
  document.getElementById('refund').addEventListener('click', () => send(-100,0));
  document.getElementById('retry').addEventListener('click', () => { if (!lastPayload) { log.textContent = 'Belum ada transaksi untuk di-retry.'; return; } void post(lastPayload); });
  document.getElementById('new-round').addEventListener('click', () => { roundInput.value = newId('ROUND'); lastPayload = null; log.textContent = 'Ronde baru dibuat.'; });
})();`;
