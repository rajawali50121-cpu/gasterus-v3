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

const { spinOriginalSlotForMember } = await import('../src/casino/original-slot-service.js');
const migration = await readFile(new URL('../migrations/080_gasterus_original_casino_rounds.sql', import.meta.url), 'utf8');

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
        if (sql.includes('SELECT id,member_id,request_id,game_code,bet_per_line')) {
          const row = rounds.get(key);
          return { rows: row ? [{ ...row }] : [] };
        }
        if (sql.includes('INSERT INTO casino_original_game_rounds')) {
          if (rounds.has(values[1] + ':' + values[2])) return { rows: [] };
          const row = { id: values[0], member_id: values[1], request_id: values[2], game_code: values[3],
            bet_per_line: values[4], total_bet: values[5], payout: values[6],
            result: JSON.parse(values[7]), created_at: new Date() };
          rounds.set(values[1] + ':' + values[2], row);
          return { rows: [{ ...row }] };
        }
        throw new Error('Unhandled fake SQL: ' + sql);
      }});
    } finally { release(); }
  };
  return { transaction, rounds };
}

test('demo slot round persists once and returns stored result for replay', async () => {
  const memberId = randomUUID(), requestId = randomUUID(), store = fakeTransaction();
  let spinCalls = 0;
  const spin = ({ betPerLine }) => {
    spinCalls += 1;
    return { gameCode: 'GASTERUS_ORIGINAL_SLOT_01', mode: 'DEMO', betPerLine,
      totalBet: betPerLine * 20, payout: 100, grid: [], lineWins: [] };
  };
  const first = await spinOriginalSlotForMember(memberId, { requestId, betPerLine: 5 }, { transaction: store.transaction, spin });
  const replay = await spinOriginalSlotForMember(memberId, { requestId, betPerLine: 5 }, { transaction: store.transaction, spin });
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.equal(first.roundId, replay.roundId);
  assert.deepEqual(first.result, replay.result);
  assert.equal(spinCalls, 1);
  assert.equal(store.rounds.size, 1);
});

test('demo slot idempotency key cannot be reused with a different stake', async () => {
  const memberId = randomUUID(), requestId = randomUUID(), store = fakeTransaction();
  const spin = ({ betPerLine }) => ({ gameCode: 'GASTERUS_ORIGINAL_SLOT_01', mode: 'DEMO',
    betPerLine, totalBet: betPerLine * 20, payout: 0 });
  await spinOriginalSlotForMember(memberId, { requestId, betPerLine: 5 }, { transaction: store.transaction, spin });
  await assert.rejects(spinOriginalSlotForMember(memberId, { requestId, betPerLine: 6 }, { transaction: store.transaction, spin }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(store.rounds.size, 1);
});

test('demo slot service rejects malformed member and request identifiers', async () => {
  const store = fakeTransaction();
  await assert.rejects(spinOriginalSlotForMember('not-a-member-id', { requestId: randomUUID(), betPerLine: 5 }, { transaction: store.transaction }), { code: 'CASINO_MEMBER_INVALID' });
  await assert.rejects(spinOriginalSlotForMember(randomUUID(), { requestId: 'not-a-uuid', betPerLine: 5 }, { transaction: store.transaction }), { code: 'CASINO_REQUEST_ID_INVALID' });
});

test('original casino migration is demo-only, idempotent and non-destructive', () => {
  assert.match(migration, /mode TEXT NOT NULL CHECK \(mode = 'DEMO'\)/);
  assert.match(migration, /UNIQUE \(member_id, request_id\)/);
  assert.match(migration, /CHECK \(total_bet = bet_per_line \* 20\)/);
  assert.match(migration, /ON DELETE RESTRICT/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON casino_original_game_rounds/);
  assert.match(migration, /BEFORE TRUNCATE ON casino_original_game_rounds/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(migration, /^\s*(?:DROP TABLE|TRUNCATE TABLE|DELETE FROM)\b/im);
});
