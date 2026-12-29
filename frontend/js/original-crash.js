import { api } from './api.js';

let pendingIdempotencyKey = null;

const state = { enabled: false, busy: false };
const el = id => document.getElementById(id);

function setBusy(busy) {
  state.busy = busy;
  const button = el('crash-start');
  const bet = el('crash-bet');
  const cashout = el('crash-cashout');
  if (button) button.disabled = busy || !state.enabled;
  if (bet) bet.disabled = busy;
  if (cashout) cashout.disabled = busy;
  const machine = document.querySelector('.crash-machine');
  if (machine) {
    machine.classList.toggle('is-running', busy);
    if (busy) machine.classList.remove('is-bust');
  }
}

async function startRound() {
  if (state.busy || !state.enabled) return;
  const betCredits = Number(el('crash-bet')?.value || 100);
  const cashoutX100 = Number(el('crash-cashout')?.value || 150);
  if (!Number.isSafeInteger(cashoutX100) || cashoutX100 < 101) {
    el('crash-result').textContent = 'Target auto cashout minimum adalah 1,01×.';
    return;
  }
  setBusy(true);
  el('crash-result').textContent = 'Roket meluncur…';
  try {
    const response = await api.post('/api/member/casino/original/crash/round', { betCredits, cashoutX100, idempotencyKey: pendingIdempotencyKey ||= crypto.randomUUID() });
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !Number.isSafeInteger(result.crashX100)) {
      throw new Error('Respons Crash tidak valid.');
    pendingIdempotencyKey = null;
    }
    const crashMultiplier = (result.crashX100 / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 });
    const targetMultiplier = (result.cashoutX100 / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 });
    el('crash-point').textContent = crashMultiplier + '×';
    el('crash-target').textContent = targetMultiplier + '×';
    el('crash-win').textContent = Number(result.payoutCredits || 0).toLocaleString('id-ID');
    el('crash-net').textContent = Number(result.netCredits || 0).toLocaleString('id-ID');
    el('crash-result').textContent = result.didCashOut
      ? 'AUTO CASHOUT BERHASIL · +' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo'
      : 'BUST · ' + Number(result.netCredits).toLocaleString('id-ID') + ' kredit demo';
    if (!result.didCashOut) document.querySelector('.crash-machine')?.classList.add('is-bust');
  } catch (error) {
    el('crash-result').textContent = error?.data?.error?.message || error?.message || 'Crash tidak tersedia.';
  } finally {
    setBusy(false);
  }
}

async function init() {
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.enabled === true && status?.mode === 'DEMO';
    el('crash-result').textContent = state.enabled
      ? 'Crash demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Crash belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('crash-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

el('crash-start')?.addEventListener('click', startRound);
init();
