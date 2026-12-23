import { api } from './api.js';

const gridNode = document.getElementById('slot-grid');
const resultNode = document.getElementById('slot-result');
const betNode = document.getElementById('bet-per-line');
const spinButton = document.getElementById('spin-button');

const SYMBOL_ICON = Object.freeze({
  CROWN: '👑', TIGER: '🐅', LOTUS: '🌺', GEM: '💎',
  ORB: '🔮', WILD: '⭐', SCATTER: '🪷'
});

function renderGrid(grid, winningLines = []) {
  const winningCells = new Set();
  for (const win of winningLines) {
    for (const cell of win.cells || []) winningCells.add(cell.row + ':' + cell.reel);
  }
  gridNode.replaceChildren();
  for (let row = 0; row < 3; row += 1) {
    for (let reel = 0; reel < 5; reel += 1) {
      const cell = document.createElement('div');
      cell.className = 'reel-cell' + (winningCells.has(row + ':' + reel) ? ' win' : '');
      cell.textContent = SYMBOL_ICON[grid[row][reel]] || '•';
      cell.setAttribute('aria-label', grid[row][reel]);
      gridNode.appendChild(cell);
    }
  }
}

function showError(error) {
  resultNode.textContent = error?.data?.error?.message || error?.message || 'Spin gagal diproses.';
}

spinButton.addEventListener('click', async () => {
  const betPerLine = Number(betNode.value);
  if (!Number.isSafeInteger(betPerLine) || betPerLine < 1 || betPerLine > 10000) {
    resultNode.textContent = 'Taruhan demo harus bilangan bulat antara 1 dan 10000.';
    return;
  }

  spinButton.disabled = true;
  resultNode.textContent = 'Server sedang membuat hasil permainan...';
  try {
    const requestId = crypto.randomUUID();
    const response = await api.post('/api/member/casino/original/slot/spin', { requestId, betPerLine });
    const round = response?.data ?? response;
    renderGrid(round.result.grid, round.result.lineWins);
    resultNode.replaceChildren();
    const headline = document.createElement('span');
    headline.textContent = round.payout > 0
      ? 'DEMO PAYOUT: ' + round.payout.toLocaleString('id-ID') + ' kredit'
      : 'Belum ada kemenangan pada ronde ini.';
    resultNode.appendChild(headline);
    const detail = document.createElement('small');
    detail.textContent = 'Taruhan demo: ' + round.totalBet.toLocaleString('id-ID') +
      ' · Scatter: ' + round.result.scatterCount +
      ' · Round: ' + round.roundId.slice(0, 8);
    resultNode.appendChild(detail);
  } catch (error) {
    showError(error);
  } finally {
    spinButton.disabled = false;
  }
});
