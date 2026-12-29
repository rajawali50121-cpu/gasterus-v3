import { createOriginalSlotSpin } from '../src/casino/original-slot-engine.js';

function seededRandomInt(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return (min, max) => {
    const range = max - min;
    const limit = Math.floor(0x100000000 / range) * range;
    let value;
    do {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      value = state;
    } while (value >= limit);
    return min + (value % range);
  };
}

const paidSpins = Number(process.argv[2] || 50000);
const seed = Number(process.argv[3] || 20261223);
const betCredits = 200;
if (!Number.isSafeInteger(paidSpins) || paidSpins < 1000 || paidSpins > 1000000) {
  throw new Error('paidSpins must be an integer between 1,000 and 1,000,000');
}
if (!Number.isSafeInteger(seed) || seed < 1 || seed > 0xffffffff) {
  throw new Error('seed must be an unsigned 32-bit integer greater than zero');
}

const randomIntImpl = seededRandomInt(seed);
let totalStake = 0;
let paidSpinPayout = 0;
let bonusSpinPayout = 0;
let freeSpinCount = 0;
let paidHits = 0;
let bonusHits = 0;
let maxSingleSpinWin = 0;

for (let index = 0; index < paidSpins; index += 1) {
  const paid = createOriginalSlotSpin({
    betCredits,
    randomIntImpl,
    roundId: 'simulation-paid-' + index
  });
  totalStake += paid.stakeCredits;
  paidSpinPayout += paid.winCredits;
  if (paid.winCredits > 0) paidHits += 1;
  maxSingleSpinWin = Math.max(maxSingleSpinWin, paid.winCredits);

  for (let bonus = 0; bonus < paid.freeSpinsAwarded; bonus += 1) {
    const free = createOriginalSlotSpin({
      betCredits,
      freeSpin: true,
      randomIntImpl,
      roundId: 'simulation-free-' + index + '-' + bonus
    });
    freeSpinCount += 1;
    bonusSpinPayout += free.winCredits;
    if (free.winCredits > 0) bonusHits += 1;
    maxSingleSpinWin = Math.max(maxSingleSpinWin, free.winCredits);
  }
}

const totalPayout = paidSpinPayout + bonusSpinPayout;
const result = {
  gameCode: 'GASTERUS_FORTUNE',
  mode: 'DETERMINISTIC_SIMULATION_ONLY',
  seed,
  paidSpins,
  freeSpinCount,
  totalStakeDemoCredits: totalStake,
  paidSpinPayoutDemoCredits: paidSpinPayout,
  freeSpinPayoutDemoCredits: bonusSpinPayout,
  totalPayoutDemoCredits: totalPayout,
  baseGameReturnPercent: Number((paidSpinPayout / totalStake * 100).toFixed(4)),
  totalReturnIncludingFreeSpinsPercent: Number((totalPayout / totalStake * 100).toFixed(4)),
  paidSpinHitRatePercent: Number((paidHits / paidSpins * 100).toFixed(4)),
  freeSpinHitRatePercent: freeSpinCount ? Number((bonusHits / freeSpinCount * 100).toFixed(4)) : 0,
  maxSingleSpinWinDemoCredits: maxSingleSpinWin,
  disclaimer: 'Empirical simulation only; not exact RTP proof, certification, or production approval.'
};
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
