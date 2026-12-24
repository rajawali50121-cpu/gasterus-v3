import { api } from './api.js';

let pendingIdempotencyKey = null;

const state = { enabled: false, busy: false };
const el = id => document.getElementById(id);

function renderCards(container, cards) {
  const root = el(container);
  if (!root) return;
  root.replaceChildren();
  for (const card of cards) {
    const node = document.createElement('div');
    node.className = 'baccarat-card' + (card.suit === '♥' || card.suit === '♦' ? ' is-red' : '');
    const top = document.createElement('span');
    top.className = 'baccarat-card-top';
    top.textContent = card.label;
    const suit = document.createElement('span');
    suit.className = 'baccarat-card-suit';
    suit.textContent = card.suit;
    node.append(top, suit);
    root.appendChild(node);
  }
}

function setBusy(busy) {
  state.busy = busy;
  const button = el('baccarat-deal');
  const bet = el('baccarat-bet');
  const side = el('baccarat-side');
  if (button) button.disabled = busy || !state.enabled;
  if (bet) bet.disabled = busy;
  if (side) side.disabled = busy;
}

async function deal() {
  if (state.busy || !state.enabled) return;
  const betCredits = Number(el('baccarat-bet')?.value || 100);
  const betSide = String(el('baccarat-side')?.value || 'PLAYER');
  setBusy(true);
  el('baccarat-result').textContent = 'Kartu sedang dibagikan…';
  try {
    const response = await api.post('/api/member/casino/original/baccarat/round', { betCredits, betSide, idempotencyKey: pendingIdempotencyKey ||= crypto.randomUUID() });
    const result = response?.data ?? response;
    if (!result || result.mode !== 'DEMO' || !Array.isArray(result.playerCards) || !Array.isArray(result.bankerCards)) {
      throw new Error('Respons Baccarat tidak valid.');
    pendingIdempotencyKey = null;
    }
    renderCards('baccarat-player-cards', result.playerCards);
    renderCards('baccarat-banker-cards', result.bankerCards);
    el('baccarat-player-total').textContent = String(result.playerTotal);
    el('baccarat-banker-total').textContent = String(result.bankerTotal);
    el('baccarat-winner').textContent = result.winner;
    el('baccarat-payout').textContent = Number(result.payoutCredits || 0).toLocaleString('id-ID');
    el('baccarat-net').textContent = Number(result.netCredits || 0).toLocaleString('id-ID');
    el('baccarat-result').textContent = result.natural
      ? 'NATURAL · ' + result.winner
      : 'HASIL RONDE · ' + result.winner;
  } catch (error) {
    el('baccarat-result').textContent = error?.data?.error?.message || error?.message || 'Baccarat tidak tersedia.';
  } finally {
    setBusy(false);
  }
}

async function init() {
  try {
    const response = await api.get('/api/member/casino/original/status');
    const status = response?.data ?? response;
    state.enabled = status?.enabled === true && status?.mode === 'DEMO';
    el('baccarat-result').textContent = state.enabled
      ? 'Baccarat demo siap. Kredit demo tidak memiliki nilai uang.'
      : 'GASTERUS Baccarat belum diaktifkan pada environment ini.';
  } catch (error) {
    state.enabled = false;
    el('baccarat-result').textContent = error?.data?.error?.message || 'Status game tidak dapat diverifikasi. Permainan dikunci.';
  }
  setBusy(false);
}

el('baccarat-deal')?.addEventListener('click', deal);
init();
