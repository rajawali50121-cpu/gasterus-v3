import { api } from './api.js';

const betNode = document.getElementById('crash-bet');
const targetNode = document.getElementById('crash-target');
const playButton = document.getElementById('crash-play');
const multiplierNode = document.getElementById('multiplier');
const labelNode = document.getElementById('stage-label');
const resultNode = document.getElementById('crash-result');

function formatMultiplier(bp) {
  return (bp / 10000).toFixed(2) + '×';
}

function showError(error) {
  resultNode.textContent = error?.data?.error?.message || error?.message || 'Ronde demo gagal diproses.';
}

playButton.addEventListener('click', async () => {
  const bet = Number(betNode.value);
  const target = Number(targetNode.value);
  const targetMultiplierBp = Math.round(target * 10000);
  if (!Number.isSafeInteger(bet) || bet < 1 || bet > 10000) {
    resultNode.textContent = 'Taruhan demo harus bilangan bulat 1–10000.';
    return;
  }
  if (!Number.isFinite(target) || Math.abs(target * 10000 - targetMultiplierBp) > 0.000001 ||
      targetMultiplierBp < 101 || targetMultiplierBp > 100000) {
    resultNode.textContent = 'Target harus dua desimal, antara 1.01× dan 10.00×.';
    return;
  }

  playButton.disabled = true;
  multiplierNode.classList.remove('crashed');
  multiplierNode.textContent = '•••';
  labelNode.textContent = 'SERVER MENENTUKAN HASIL';
  resultNode.textContent = 'Memproses ronde demo secara aman...';
  try {
    const response = await api.post('/api/member/casino/original/crash/play', {
      requestId: crypto.randomUUID(), bet, targetMultiplierBp
    });
    const round = response?.data ?? response;
    const result = round.result;
    multiplierNode.textContent = formatMultiplier(result.crashMultiplierBp);
    multiplierNode.classList.toggle('crashed', !result.cashedOut);
    labelNode.textContent = result.cashedOut ? 'TARGET TERCAPAI' : 'CRASH';
    resultNode.replaceChildren();
    const headline = document.createElement('span');
    headline.textContent = result.cashedOut
      ? 'DEMO PAYOUT: ' + result.payout.toLocaleString('id-ID') + ' kredit'
      : 'RONDE CRASH — payout demo 0';
    resultNode.appendChild(headline);
    const detail = document.createElement('small');
    detail.textContent = 'Target: ' + formatMultiplier(result.targetMultiplierBp) +
      ' · Taruhan: ' + result.bet.toLocaleString('id-ID') +
      ' · Round: ' + round.roundId.slice(0, 8) +
      (round.duplicate ? ' · replay idempotent' : '');
    resultNode.appendChild(detail);
  } catch (error) {
    labelNode.textContent = 'GAGAL';
    showError(error);
  } finally {
    playButton.disabled = false;
  }
});
