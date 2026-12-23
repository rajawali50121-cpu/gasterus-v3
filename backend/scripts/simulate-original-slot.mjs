import { spinOriginalSlot } from '../src/casino/original-slot-engine.js';

function parseIntegerArg(name, fallback, min, max) {
  const prefix = `--${name}=`;
  const raw = process.argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid --${name}; expected integer ${min}..${max}`);
  }
  return value;
}

function createSeededRandomIndex(seed) {
  let state = seed >>> 0;
  if (state === 0) state = 0x6d2b79f5;
  return maxExclusive => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % maxExclusive;
  };
}

const spins = parseIntegerArg('spins', 1000000, 1000, 5000000);
const seed = parseIntegerArg('seed', 20261224, 1, 0xffffffff);
const randomIndex = createSeededRandomIndex(seed);
let totalStake = 0;
let totalPayout = 0;
let winningSpins = 0;
let maximumPayout = 0;
let squaredReturnSum = 0;

for (let index = 0; index < spins; index += 1) {
  const result = spinOriginalSlot({ betPerLine: 1, randomIndex });
  totalStake += result.totalBet;
  totalPayout += result.payout;
  if (result.payout > 0) winningSpins += 1;
  if (result.payout > maximumPayout) maximumPayout = result.payout;
  const returnRatio = result.payout / result.totalBet;
  squaredReturnSum += returnRatio * returnRatio;
}

const meanReturn = totalPayout / totalStake;
const populationVariance = Math.max(0, squaredReturnSum / spins - meanReturn * meanReturn);
const sampleVariance = spins > 1 ? populationVariance * spins / (spins - 1) : 0;
const standardError = Math.sqrt(sampleVariance / spins);
const confidenceMargin = 1.96 * standardError;
const report = {
  gameCode: 'GASTERUS_ORIGINAL_SLOT_01',
  mode: 'SIMULATION_ONLY',
  seed,
  spins,
  paylines: 20,
  totalStake,
  totalPayout,
  rtpPercent: Number((meanReturn * 100).toFixed(4)),
  hitFrequencyPercent: Number((winningSpins / spins * 100).toFixed(4)),
  standardDeviationPerStake: Number(Math.sqrt(populationVariance).toFixed(6)),
  rtp95ConfidenceIntervalPercent: [
    Number(Math.max(0, (meanReturn - confidenceMargin) * 100).toFixed(4)),
    Number(((meanReturn + confidenceMargin) * 100).toFixed(4))
  ],
  maximumPayoutMultiplier: Number((maximumPayout / 20).toFixed(4)),
  certification: 'NOT_CERTIFIED'
};

process.stdout.write(JSON.stringify(report, null, 2) + '\n');
