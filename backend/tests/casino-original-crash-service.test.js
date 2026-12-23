import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://user:pass@localhost/db',
  REDIS_URL: 'redis://localhost:6379', MEMBER_PROXY_SECRET: 'm'.repeat(48),
  ADMIN_PROXY_SECRET: 'a'.repeat(48), OPS_INTERNAL_SECRET: 'o'.repeat(48),
  SESSION_HMAC_KEY: 's'.repeat(48), API_KEY_PEPPER: 'p'.repeat(48)
});
const { playOriginalCrashForMember } = await import('../src/casino/original-crash-service.js');
const migration = await readFile(new URL('../migrations/081_gasterus_original_crash_rounds.sql', import.meta.url), 'utf8');

function fakeTransaction() {
  const rounds = new Map();
  let tail = Promise.resolve();
  const transaction = async fn => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await fn({ async query(sql, values = []) {
        const key = values.length >= 2 ? values[0] + ':' + values[1] : '';
        if (sql.includes('SELECT id,member_id,request_id,game_code,bet,target_multiplier_bp')) {
          const row = rounds.get(key);
          return { rows: row ? [{ ...row }] : [] };
        }
        if (sql.includes('INSERT INTO casino_original_crash_rounds')) {
          const rowKey = values[1] + ':' + values[2];
          if (rounds.has(rowKey)) return { rows: [] };
          const row = { id: values[0], member_id: values[1], request_id: values[2], game_code: values[3],
            bet: values[4], target_multiplier_bp: values[5], payout: values[6],
            result: JSON.parse(values[7]), created_at: new Date() };
          rounds.set(rowKey, row);
          return { rows: [{ ...row }] };
        }
        throw new Error('Unhandled fake SQL: ' + sql);
      }});
    } finally { release(); }
  };
  return { transaction, rounds };
}

test('crash demo round is persisted once and replay returns the stored result', async () => {
  const memberId = randomUUID(), requestId = randomUUID(), store = fakeTransaction();
  let playCalls = 0;
  const play = ({ bet, targetMultiplierBp }) => {
    playCalls += 1;
    return { gameCode: 'GASTERUS_ORIGINAL_CRASH_01', mode: 'DEMO', bet, targetMultiplierBp,
      crashMultiplierBp: 19800, cashedOut: true, payout: 150, net: 50 };
  };
  const first = await playOriginalCrashForMember(memberId, { requestId, bet: 100, targetMultiplierBp: 15000 }, { transaction: store.transaction, play });
  const replay = await playOriginalCrashForMember(memberId, { requestId, bet: 100, targetMultiplierBp: 15000 }, { transaction: store.transaction, play });
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.equal(first.roundId, replay.roundId);
  assert.deepEqual(first.result, replay.result);
  assert.equal(playCalls, 1);
  assert.equal(store.rounds.size, 1);
});

test('crash idempotency key cannot be reused with different parameters', async () => {
  const memberId = randomUUID(), requestId = randomUUID(), store = fakeTransaction();
  const play = ({ bet, targetMultiplierBp }) => ({ gameCode: 'GASTERUS_ORIGINAL_CRASH_01',
    mode: 'DEMO', bet, targetMultiplierBp, crashMultiplierBp: 10000, cashedOut: false, payout: 0, net: -bet });
  await playOriginalCrashForMember(memberId, { requestId, bet: 100, targetMultiplierBp: 15000 }, { transaction: store.transaction, play });
  await assert.rejects(playOriginalCrashForMember(memberId, { requestId, bet: 101, targetMultiplierBp: 15000 }, { transaction: store.transaction, play }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(store.rounds.size, 1);
});

test('crash service rejects malformed identifiers and unsafe parameters', async () => {
  const store = fakeTransaction();
  await assert.rejects(playOriginalCrashForMember('bad', { requestId: randomUUID(), bet: 10, targetMultiplierBp: 15000 }, { transaction: store.transaction }), { code: 'CASINO_MEMBER_INVALID' });
  await assert.rejects(playOriginalCrashForMember(randomUUID(), { requestId: 'bad', bet: 10, targetMultiplierBp: 15000 }, { transaction: store.transaction }), { code: 'CASINO_REQUEST_ID_INVALID' });
  await assert.rejects(playOriginalCrashForMember(randomUUID(), { requestId: randomUUID(), bet: 10, targetMultiplierBp: 10000 }, { transaction: store.transaction }), { code: 'CASINO_CRASH_TARGET_INVALID' });
});

test('crash migration is demo-only, member-idempotent and append-only', () => {
  assert.match(migration, /game_code = 'GASTERUS_ORIGINAL_CRASH_01'/);
  assert.match(migration, /mode TEXT NOT NULL CHECK \(mode = 'DEMO'\)/);
  assert.match(migration, /UNIQUE \(member_id, request_id\)/);
  assert.match(migration, /ON DELETE RESTRICT/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON casino_original_crash_rounds/);
  assert.match(migration, /BEFORE TRUNCATE ON casino_original_crash_rounds/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(migration, /^\s*(?:DROP TABLE|TRUNCATE TABLE|DELETE FROM)\b/im);
});
