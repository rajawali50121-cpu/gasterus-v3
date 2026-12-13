import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const seedPath = fileURLToPath(new URL('../migrations/seed.js', import.meta.url));
const seed = readFileSync(seedPath, 'utf8');
const conflictStart = seed.indexOf('ON CONFLICT(provider_path)');
const paramsStart = seed.indexOf('`, [', conflictStart);
const conflictClause = seed.slice(conflictStart, paramsStart);

test('deployment seed never overwrites operational result, status, date or verification state', () => {
  assert.ok(conflictStart >= 0, 'provider_path conflict clause must exist');
  assert.ok(paramsStart > conflictStart, 'seed parameter list must follow the conflict clause');
  assert.doesNotMatch(conflictClause, /\b(result|status|draw_date|verification_status|source_updated_at)\s*=/i);
  assert.match(conflictClause, /slug\s*=\s*EXCLUDED\.slug/i);
  assert.match(conflictClause, /code\s*=\s*EXCLUDED\.code/i);
  assert.match(conflictClause, /name\s*=\s*EXCLUDED\.name/i);
});

test('seed still supplies initial result and status for new market rows', () => {
  assert.match(seed, /INSERT INTO markets\([\s\S]*?\bresult\b[\s\S]*?\bstatus\b[\s\S]*?\)\s*VALUES/i);
  assert.match(seed, /m\.result\s*\|\|\s*'0000'/);
  assert.match(seed, /m\.status/);
});

test('seed leaves existing betting and lottery game configuration rows unchanged', () => {
  assert.match(seed, /INSERT INTO market_betting_configs[\s\S]*?ON CONFLICT DO NOTHING/);
  assert.match(seed, /INSERT INTO lottery_game_configs[\s\S]*?ON CONFLICT\(market_id,game_code\) DO NOTHING/);
});

test('seed migration passes Node syntax validation', () => {
  execFileSync(process.execPath, ['--check', seedPath], { stdio: 'pipe' });
});
