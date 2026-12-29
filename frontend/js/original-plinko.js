import { api } from './api.js';

let pendingIdempotencyKey = null;

const MULTIPLIERS_X100 = [1200, 500, 250, 150, 100, 80, 60, 80, 100, 150, 250, 500, 1200];
const state = { enabled: false, busy: false };
const el = id => document.getElementById(id);

function renderBoard() {
  const rows = el('plinko-rows');
  const buckets = el('plinko-buckets');
  if (!rows || !buckets) return;
  rows.replaceChildren();
  for (let row = 0; row < 12; row += 1) {
    const line = document.createElement('div');
    line.className = 'plinko-peg-row';
    for (let peg = 0; peg <= row; peg += 1) {
      const dot = document.createElement('span');
      dot.className = 'plinko-peg';
      line.appendChild(dot);
    }
    rows.appendChild(line);
  }
  buckets.replaceChildren();
  for (const multiplier of MULTIPLIERS_X100) {
    const bucket = document.createElement('span');
    bucket.className = 'plinko-bucket';
    bucket.textContent = (multiplier / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 }) + '×';
    buckets.appendChild(bucket);
  }
}

function setBusy(busy) {
  state.busy = busy;
  const button = el('plinko-drop');
  const bet = el('plinko-bet');
  if (button) button.disabled = busy || !state.enabled;
  if (bet) bet.disabled = busy;
}

async function dropBall() {
  if (state.busy || !state.enabled) return;
  const betCredits = Number(el('plinko-bet')?.value || 100);
  setBusy(true);
  el('plinko-result').textContent = 'Bola sedang dijatuhkan…';
  try {
    const response = await api.post('/api/member/casino/original/plinko/drop', { betCredits, idempotencyKey: pendingIdempotencyKey ||= crypto.randomUUID() });
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !Array.isArray(result.path) || result.path.length !== 12) {
      throw new Error('Respons Plinko tidak valid.');
    pendingIdempotencyKey = null;
    }
    el('plinko-path').textContent = result.path.join(' · ');
    el('plinko-win').textContent = Number(result.payoutCredits || 0).toLocaleString('id-ID');
    el('plinko-bucket').textContent = String(result.bucket + 1);
    el('plinko-multiplier').textContent = (result.multiplierX100 / 100).toLocaleString('id-ID') + '×';
    const allBuckets = [...document.querySelectorAll('.plinko-bucket')];
    allBuckets.forEach((bucket, index) => bucket.classList.toggle('is-hit', index === result.bucket));
    el('plinko-result').textContent = result.netCredits >= 0
      ? 'HASIL POSITIF · ' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo bersih'
      : 'Hasil ronde: ' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo';
  } catch (error) {
    el('plinko-result').textContent = error?.data?.error?.message || error?.message || 'Plinko tidak tersedia.';
  } finally {
    setBusy(false);
  }
}

async function init() {
  renderBoard();
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.enabled === true && status?.mode === 'DEMO';
    el('plinko-result').textContent = state.enabled
      ? 'Plinko demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Plinko belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('plinko-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

el('plinko-drop')?.addEventListener('click', dropBall);
init();
