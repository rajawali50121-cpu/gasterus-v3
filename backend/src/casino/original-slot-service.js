import { randomUUID } from 'node:crypto';
import { tx } from '../db.js';
import { AppError, assert } from '../errors.js';
import { spinOriginalSlot } from './original-slot-engine.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toRound(row, duplicate = false) {
  return {
    roundId: row.id,
    requestId: row.request_id,
    gameCode: row.game_code,
    mode: 'DEMO',
    betPerLine: Number(row.bet_per_line),
    totalBet: Number(row.total_bet),
    payout: Number(row.payout),
    result: row.result,
    createdAt: row.created_at,
    duplicate
  };
}

export async function spinOriginalSlotForMember(memberId, input = {}, { transaction = tx, spin = spinOriginalSlot } = {}) {
  assert(typeof memberId === 'string' && UUID_PATTERN.test(memberId),
    401, 'Sesi member tidak valid.', 'CASINO_MEMBER_INVALID');

  const requestId = String(input.requestId || '').trim();
  assert(UUID_PATTERN.test(requestId), 400, 'requestId harus berupa UUID.', 'CASINO_REQUEST_ID_INVALID');
  const betPerLine = input.betPerLine;
  assert(Number.isSafeInteger(betPerLine) && betPerLine >= 1 && betPerLine <= 10000,
    400, 'Taruhan demo per garis harus berupa bilangan bulat 1–10000.', 'CASINO_SLOT_BET_INVALID');

  return transaction(async client => {
    const existing = await client.query(
      `SELECT id,member_id,request_id,game_code,bet_per_line,total_bet,payout,result,created_at
       FROM casino_original_game_rounds WHERE member_id=$1 AND request_id=$2 FOR UPDATE`,
      [memberId, requestId]
    );
    if (existing.rows[0]) {
      if (Number(existing.rows[0].bet_per_line) !== betPerLine) {
        throw new AppError(409, 'requestId sudah digunakan dengan taruhan berbeda.', 'IDEMPOTENCY_CONFLICT');
      }
      return toRound(existing.rows[0], true);
    }

    const result = spin({ betPerLine });
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO casino_original_game_rounds
        (id,member_id,request_id,game_code,mode,bet_per_line,total_bet,payout,result)
       VALUES($1,$2,$3,$4,'DEMO',$5,$6,$7,$8::jsonb)
       ON CONFLICT(member_id,request_id) DO NOTHING
       RETURNING id,member_id,request_id,game_code,bet_per_line,total_bet,payout,result,created_at`,
      [id, memberId, requestId, result.gameCode, betPerLine, result.totalBet, result.payout, JSON.stringify(result)]
    );

    if (inserted.rows[0]) return toRound(inserted.rows[0], false);

    const raced = await client.query(
      `SELECT id,member_id,request_id,game_code,bet_per_line,total_bet,payout,result,created_at
       FROM casino_original_game_rounds WHERE member_id=$1 AND request_id=$2 FOR UPDATE`,
      [memberId, requestId]
    );
    if (!raced.rows[0]) throw new AppError(500, 'Ronde slot tidak dapat dipastikan.', 'CASINO_SLOT_ROUND_UNAVAILABLE');
    if (Number(raced.rows[0].bet_per_line) !== betPerLine) {
      throw new AppError(409, 'requestId sudah digunakan dengan taruhan berbeda.', 'IDEMPOTENCY_CONFLICT');
    }
    return toRound(raced.rows[0], true);
  });
}
