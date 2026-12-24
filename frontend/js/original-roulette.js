import { api } from './api.js';

let pendingIdempotencyKey = null;

const state = { enabled: false, busy: false };
const el = id => document.getElementById(id);

function updateSelection() {
  const straight = el('roulette-type')?.value === 'STRAIGHT';
  const control = el('roulette-number-control');
  const select = el('roulette-number');
  if (control) control.hidden = !straight;
  if (select) select.disabled = state.busy || !straight;
}

function setBusy(busy) {
  state.busy = busy;
  const button = el('roulette-spin');
  const bet = el('roulette-bet');
  const type = el('roulette-type');
  if (button) button.disabled = busy || !state.enabled;
  if (bet) bet.disabled = busy;
  if (type) type.disabled = busy;
  updateSelection();
}

async function spin() {
  if (state.busy || !state.enabled) return;
  const betCredits = Number(el('roulette-bet')?.value || 100);
  const betType = String(el('roulette-type')?.value || 'RED');
  const selection = betType === 'STRAIGHT' ? Number(el('roulette-number')?.value || 0) : null;
  setBusy(true);
  el('roulette-result').textContent = 'Roda sedang berputar…';
  try {
    const response = await api.post('/api/member/casino/original/roulette/spin', { betCredits, betType, selection, idempotencyKey: pendingIdempotencyKey ||= crypto.randomUUID() });
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !Number.isInteger(result.number) || result.number < 0 || result.number > 36) {
      throw new Error('Respons Roulette tidak valid.');
    pendingIdempotencyKey = null;
    }
    const color = String(result.color || '').toLowerCase();
    el('roulette-number-result').textContent = String(result.number);
    el('roulette-color-result').textContent = result.color;
    el('roulette-color-result').className = 'roulette-color is-' + color;
    el('roulette-win').textContent = Number(result.payoutCredits || 0).toLocaleString('id-ID');
    el('roulette-net').textContent = Number(result.netCredits || 0).toLocaleString('id-ID');
    el('roulette-bet-label').textContent = result.betType + (result.selection === null ? '' : ' ' + result.selection);
    el('roulette-result').textContent = result.won
      ? 'MENANG · +' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo'
      : 'TIDAK MENANG · ' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo';
  } catch (error) {
    el('roulette-result').textContent = error?.data?.error?.message || error?.message || 'Roulette tidak tersedia.';
  } finally {
    setBusy(false);
  }
}

async function init() {
  const number = el('roulette-number');
  for (let value = 0; value <= 36; value += 1) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = String(value);
    number.appendChild(option);
  }
  updateSelection();
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.enabled === true && status?.mode === 'DEMO';
    el('roulette-result').textContent = state.enabled
      ? 'Roulette demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Roulette belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('roulette-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

el('roulette-type')?.addEventListener('change', updateSelection);
el('roulette-spin')?.addEventListener('click', spin);
init();
