import { api } from './api.js';

const symbols = Object.freeze({
  A: '🐉', B: '🐅', C: '🏯', D: '💎', E: '🪷', F: '🪙', W: '⭐', S: '🎴'
});
const state = { enabled: false, freeSpins: 0, busy: false, pendingIdempotencyKey: null };
const el = id => document.getElementById(id);

function renderGrid(grid) {
  const root = el('slot-reels');
  if (!root || !Array.isArray(grid) || grid.length !== 5) return;
  root.replaceChildren();
  for (const reel of grid) {
    const column = document.createElement('div');
    column.className = 'slot-reel';
    for (const symbol of reel) {
      const cell = document.createElement('span');
      cell.textContent = symbols[symbol] || '·';
      column.appendChild(cell);
    }
    root.appendChild(column);
  }
}

function setBusy(busy) {
  state.busy = busy;
  const machine = document.querySelector('.slot-machine');
  const spin = el('slot-spin');
  const free = el('slot-free-spin');
  if (machine) machine.classList.toggle('is-spinning', busy);
  if (spin) spin.disabled = busy || !state.enabled || state.freeSpins > 0;
  const bet = el('slot-bet');
  if (bet) bet.disabled = busy || state.freeSpins > 0;
  if (free) free.disabled = busy || !state.enabled || state.freeSpins < 1;
}

async function spin(freeSpin = false) {
  if (state.busy || (freeSpin && state.freeSpins < 1) || (!freeSpin && state.freeSpins > 0)) return;
  const selectedBet = Number(el('slot-bet')?.value || 100);
  const betCredits = selectedBet;
  setBusy(true);
  el('slot-result').textContent = freeSpin ? 'Free spin berjalan…' : 'Gulungan sedang berputar…';
  try {
    if (!state.pendingIdempotencyKey) state.pendingIdempotencyKey = crypto.randomUUID();
    const requestPayload = { idempotencyKey: state.pendingIdempotencyKey };
    // A stale Free Spin button must fail closed, not fall back to a paid demo spin.
    if (!freeSpin) requestPayload.betCredits = betCredits;
    const response = await api.post('/api/member/casino/original/slot/spin', requestPayload);
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !Array.isArray(result.grid)) {
      throw new Error('Respons game tidak valid.');
    }
    renderGrid(result.grid);
    state.pendingIdempotencyKey = null;
    state.freeSpins = Number.isSafeInteger(result.freeSpinsRemaining)
      ? Math.max(0, result.freeSpinsRemaining)
      : 0;
    el('slot-win').textContent = Number(result.winCredits || 0).toLocaleString('id-ID');
    el('slot-scatter').textContent = String(result.scatterCount || 0);
    const winText = result.winCredits > 0
      ? 'MENANG ' + Number(result.winCredits).toLocaleString('id-ID') + ' kredit demo'
      : 'Belum ada kemenangan. Coba lagi!';
    const bonusText = result.freeSpinsAwarded > 0
      ? ' · Bonus ' + result.freeSpinsAwarded + ' free spins'
      : '';
    el('slot-result').textContent = winText + bonusText;
    el('slot-free-count').textContent = String(state.freeSpins);
  } catch (error) {
    const message = error?.data?.error?.message || error?.message || 'Game tidak tersedia.';
    el('slot-result').textContent = message;
  } finally {
    setBusy(false);
  }
}

el('slot-spin')?.addEventListener('click', () => spin(false));
el('slot-free-spin')?.addEventListener('click', () => spin(true));

async function init() {
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.originalCasinoEnabled === true && status?.mode === 'DEMO';
    state.freeSpins = Number.isSafeInteger(status?.freeSpinsRemaining) ? Math.max(0, status.freeSpinsRemaining) : 0;
    el('slot-free-count').textContent = String(state.freeSpins);
    el('slot-result').textContent = state.enabled
      ? 'Game demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Fortune belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('slot-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

init();
