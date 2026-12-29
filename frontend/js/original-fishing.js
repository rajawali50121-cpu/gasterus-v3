import { api } from './api.js';

let pendingIdempotencyKey = null;

const fishNames = Object.freeze({
  COMMON: 'Ikan Karang 🐠',
  RARE: 'Ikan Mutiara 🐡',
  EPIC: 'Ikan Naga 🐉',
  LEGENDARY: 'Ikan Emas 🐟'
});
const state = { enabled: false, busy: false };
const el = id => document.getElementById(id);

function setBusy(busy) {
  state.busy = busy;
  const button = el('fishing-shoot');
  const bet = el('fishing-bet');
  if (button) button.disabled = busy || !state.enabled;
  if (bet) bet.disabled = busy;
  document.querySelector('.fishing-machine')?.classList.toggle('is-shooting', busy);
}

async function shoot() {
  if (state.busy || !state.enabled) return;
  const betCredits = Number(el('fishing-bet')?.value || 100);
  setBusy(true);
  el('fishing-result').textContent = 'Tembakan dilepaskan…';
  try {
    const response = await api.post('/api/member/casino/original/fishing/shot', { betCredits, idempotencyKey: pendingIdempotencyKey ||= crypto.randomUUID() });
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !fishNames[result.fishTier]) {
      throw new Error('Respons Fishing tidak valid.');
    pendingIdempotencyKey = null;
    }
    el('fishing-fish').textContent = fishNames[result.fishTier];
    el('fishing-win').textContent = Number(result.payoutCredits || 0).toLocaleString('id-ID');
    el('fishing-multiplier').textContent = result.hit
      ? (result.multiplierX100 / 100).toLocaleString('id-ID') + '×'
      : '—';
    el('fishing-result').textContent = result.hit
      ? 'IKAN TERTANGKAP · +' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo bersih'
      : 'IKAN LOLOS · ' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo';
  } catch (error) {
    el('fishing-result').textContent = error?.data?.error?.message || error?.message || 'Fishing tidak tersedia.';
  } finally {
    setBusy(false);
  }
}

async function init() {
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.enabled === true && status?.mode === 'DEMO';
    el('fishing-result').textContent = state.enabled
      ? 'Fishing demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Fishing belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('fishing-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

el('fishing-shoot')?.addEventListener('click', shoot);
init();
