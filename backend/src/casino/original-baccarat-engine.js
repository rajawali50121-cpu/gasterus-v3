import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

export const ORIGINAL_BACCARAT_CONFIG = Object.freeze({
  code: 'GASTERUS_BACCARAT',
  title: 'GASTERUS Baccarat',
  minBetCredits: 20,
  maxBetCredits: 100000,
  betStepCredits: 20
});

const SUITS = Object.freeze(['♠', '♥', '♦', '♣']);
const RANKS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

function assertBet(value) {
  if (!Number.isSafeInteger(value) ||
      value < ORIGINAL_BACCARAT_CONFIG.minBetCredits ||
      value > ORIGINAL_BACCARAT_CONFIG.maxBetCredits ||
      value % ORIGINAL_BACCARAT_CONFIG.betStepCredits !== 0) {
    throw new AppError(400, 'Taruhan demo Baccarat harus kelipatan 20 kredit dan berada dalam batas yang diizinkan.', 'ORIGINAL_BACCARAT_BET_INVALID');
  }
}

function cardValue(rank) {
  return rank >= 10 ? 0 : rank;
}

function handTotal(cards) {
  return cards.reduce((sum, card) => sum + card.value, 0) % 10;
}

export function bankerShouldDraw(bankerTotal, playerDrew, playerThirdValue = null) {
  if (!Number.isInteger(bankerTotal) || bankerTotal < 0 || bankerTotal > 9) return false;
  if (!playerDrew) return bankerTotal <= 5;
  if (!Number.isInteger(playerThirdValue) || playerThirdValue < 0 || playerThirdValue > 9) return false;
  if (bankerTotal <= 2) return true;
  if (bankerTotal === 3) return playerThirdValue !== 8;
  if (bankerTotal === 4) return playerThirdValue >= 2 && playerThirdValue <= 7;
  if (bankerTotal === 5) return playerThirdValue >= 4 && playerThirdValue <= 7;
  if (bankerTotal === 6) return playerThirdValue === 6 || playerThirdValue === 7;
  return false;
}

export function calculateBaccaratPayout({ betCredits, betSide, winner }) {
  if (!Number.isSafeInteger(betCredits) || betCredits < 0) {
    throw new AppError(400, 'Nominal Baccarat tidak valid.', 'ORIGINAL_BACCARAT_BET_INVALID');
  }
  const side = String(betSide || '').toUpperCase();
  if (!['PLAYER', 'BANKER', 'TIE'].includes(side) ||
      !['PLAYER', 'BANKER', 'TIE'].includes(winner)) {
    throw new AppError(400, 'Pilihan taruhan Baccarat tidak valid.', 'ORIGINAL_BACCARAT_SIDE_INVALID');
  }
  if (winner === 'TIE' && side !== 'TIE') return betCredits; // Player/Banker push.
  if (side !== winner) return 0;
  const multiplierX100 = side === 'PLAYER' ? 200 : side === 'BANKER' ? 195 : 900;
  const payout = Math.floor((betCredits * multiplierX100) / 100);
  if (!Number.isSafeInteger(payout)) {
    throw new AppError(500, 'Payout Baccarat tidak valid.', 'ORIGINAL_BACCARAT_PAYOUT_INVALID');
  }
  return payout;
}

function shuffledDeck(randomIntImpl) {
  const deck = SUITS.flatMap(suit => RANKS.map(rank => ({
    rank,
    suit,
    value: cardValue(rank),
    label: rank === 1 ? 'A' : rank === 11 ? 'J' : rank === 12 ? 'Q' : rank === 13 ? 'K' : String(rank)
  })));
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swapIndex = randomIntImpl(0, index + 1);
    if (!Number.isInteger(swapIndex) || swapIndex < 0 || swapIndex > index) {
      throw new AppError(500, 'Random generator Baccarat menghasilkan posisi tidak valid.', 'ORIGINAL_BACCARAT_RNG_INVALID');
    }
    [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
  }
  return deck;
}

export function createOriginalBaccaratRound({
  betCredits,
  betSide,
  randomIntImpl = randomInt,
  roundId = randomUUID()
} = {}) {
  assertBet(betCredits);
  const side = String(betSide || '').toUpperCase();
  if (!['PLAYER', 'BANKER', 'TIE'].includes(side)) {
    throw new AppError(400, 'Pilih Player, Banker, atau Tie.', 'ORIGINAL_BACCARAT_SIDE_INVALID');
  }
  if (typeof randomIntImpl !== 'function') {
    throw new AppError(500, 'Random generator Baccarat tidak tersedia.', 'ORIGINAL_BACCARAT_RNG_UNAVAILABLE');
  }

  const deck = shuffledDeck(randomIntImpl);
  let cursor = 0;
  const playerCards = [deck[cursor++], deck[cursor++]];
  const bankerCards = [deck[cursor++], deck[cursor++]];
  let playerTotal = handTotal(playerCards);
  let bankerTotal = handTotal(bankerCards);
  const natural = playerTotal >= 8 || bankerTotal >= 8;
  let playerDrew = false;

  if (!natural && playerTotal <= 5) {
    playerCards.push(deck[cursor++]);
    playerDrew = true;
    playerTotal = handTotal(playerCards);
  }

  if (!natural && bankerShouldDraw(bankerTotal, playerDrew, playerDrew ? playerCards[2].value : null)) {
    bankerCards.push(deck[cursor++]);
    bankerTotal = handTotal(bankerCards);
  }

  const winner = playerTotal > bankerTotal ? 'PLAYER'
    : bankerTotal > playerTotal ? 'BANKER' : 'TIE';
  const payoutCredits = calculateBaccaratPayout({ betCredits, betSide: side, winner });

  return Object.freeze({
    roundId,
    gameCode: ORIGINAL_BACCARAT_CONFIG.code,
    mode: 'DEMO',
    currency: 'DEMO_CREDIT',
    betCredits,
    stakeCredits: betCredits,
    betSide: side,
    playerCards,
    bankerCards,
    playerTotal,
    bankerTotal,
    natural,
    winner,
    payoutCredits,
    netCredits: payoutCredits - betCredits
  });
}
