import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ORIGINAL_SLOT_GAME_CODE,
  ORIGINAL_SLOT_PAYLINES,
  originalSlotRules,
  settleOriginalSlotGrid,
  spinOriginalSlot
} from '../src/casino/original-slot-engine.js';

test('original slot rules expose a 5x3 demo-only game with 20 paylines', () => {
  assert.equal(ORIGINAL_SLOT_GAME_CODE, 'GASTERUS_ORIGINAL_SLOT_01');
  assert.equal(originalSlotRules.reels, 5);
  assert.equal(originalSlotRules.rows, 3);
  assert.equal(originalSlotRules.paylines, 20);
  assert.equal(ORIGINAL_SLOT_PAYLINES.length, 20);
  assert.equal(originalSlotRules.mode, 'DEMO');
  assert.equal(originalSlotRules.realMoneyEnabled, false);
  assert.equal(originalSlotRules.rtpStatus, 'NOT_CERTIFIED');
});

test('slot spin uses five server-selected stop indexes and returns a 3x5 grid', () => {
  const calls = [];
  const result = spinOriginalSlot({
    betPerLine: 10,
    randomIndex: max => { calls.push(max); return 0; }
  });
  assert.equal(calls.length, 5);
  assert.equal(result.stops.length, 5);
  assert.ok(result.stops.every((stop, index) => stop === 0 && calls[index] > stop));
  assert.equal(result.grid.length, 3);
  assert.ok(result.grid.every(row => row.length === 5));
  assert.equal(result.totalBet, 200);
  assert.ok(Number.isSafeInteger(result.payout));
  assert.equal(result.mode, 'DEMO');
});

test('three matching symbols pay on a left-to-right line', () => {
  const grid = [
    ['CROWN','CROWN','CROWN','GEM','ORB'],
    ['GEM','TIGER','ORB','LOTUS','GEM'],
    ['ORB','LOTUS','TIGER','GEM','CROWN']
  ];
  const result = settleOriginalSlotGrid(grid, 10);
  assert.ok(result.lineWins.some(win => win.line === 2 && win.symbol === 'CROWN' && win.count === 3));
  assert.ok(result.linePayout >= 50);
});

test('wild substitutes for a regular symbol on a payline', () => {
  const grid = [
    ['CROWN','WILD','CROWN','GEM','ORB'],
    ['GEM','TIGER','ORB','LOTUS','GEM'],
    ['ORB','LOTUS','TIGER','GEM','CROWN']
  ];
  const result = settleOriginalSlotGrid(grid, 10);
  assert.ok(result.lineWins.some(win => win.symbol === 'CROWN' && win.count >= 3));
});

test('three or more scatter symbols award the configured scatter payout', () => {
  const grid = [
    ['SCATTER','GEM','ORB','LOTUS','TIGER'],
    ['GEM','SCATTER','ORB','LOTUS','TIGER'],
    ['ORB','LOTUS','SCATTER','GEM','CROWN']
  ];
  const result = settleOriginalSlotGrid(grid, 5);
  assert.equal(result.scatterCount, 3);
  assert.equal(result.scatterPayout, result.totalBet * 5);
});

test('five or more scatter symbols use the five-scatter top tier', () => {
  const grid = [
    ['SCATTER','SCATTER','SCATTER','SCATTER','SCATTER'],
    ['SCATTER','GEM','ORB','LOTUS','TIGER'],
    ['ORB','LOTUS','GEM','TIGER','CROWN']
  ];
  const result = settleOriginalSlotGrid(grid, 5);
  assert.equal(result.scatterCount, 6);
  assert.equal(result.scatterPayout, result.totalBet * 123);
});

test('slot rejects fractional, unsafe and out-of-range demo stakes', () => {
  const grid = Array.from({ length: 3 }, () => Array(5).fill('ORB'));
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, 10001, '10']) {
    assert.throws(() => settleOriginalSlotGrid(grid, value), { code: 'CASINO_SLOT_BET_INVALID' });
  }
});

test('slot rejects malformed grids and symbols', () => {
  assert.throws(() => settleOriginalSlotGrid([['CROWN']], 1), { code: 'CASINO_SLOT_GRID_INVALID' });
  const grid = Array.from({ length: 3 }, () => Array(5).fill('UNKNOWN'));
  assert.throws(() => settleOriginalSlotGrid(grid, 1), { code: 'CASINO_SLOT_SYMBOL_INVALID' });
});

test('slot rejects an injected RNG returning an invalid index', () => {
  assert.throws(() => spinOriginalSlot({ betPerLine: 1, randomIndex: () => -1 }), { code: 'CASINO_SLOT_RNG_INVALID' });
});

test('reproducible slot simulation reports metrics without claiming certification', () => {
  const script = fileURLToPath(new URL('../scripts/simulate-original-slot.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--spins=100000', '--seed=20261224'], {
    encoding: 'utf8',
    timeout: 60000
  });
  assert.equal(run.status, 0, run.stderr || 'simulation process failed');
  const report = JSON.parse(run.stdout);
  assert.equal(report.spins, 100000);
  assert.equal(report.seed, 20261224);
  assert.equal(report.mode, 'SIMULATION_ONLY');
  assert.equal(report.certification, 'NOT_CERTIFIED');
  assert.ok(report.rtpPercent > 90 && report.rtpPercent < 105);
  assert.equal(report.rtp95ConfidenceIntervalPercent.length, 2);
  assert.ok(report.rtp95ConfidenceIntervalPercent[0] <= report.rtpPercent);
  assert.ok(report.rtp95ConfidenceIntervalPercent[1] >= report.rtpPercent);
  assert.ok(report.hitFrequencyPercent > 0 && report.hitFrequencyPercent < 100);
  assert.ok(report.maximumPayoutMultiplier > 0);
});
