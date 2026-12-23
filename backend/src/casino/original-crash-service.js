import { randomUUID } from 'node:crypto';
import { tx } from '../db.js';
import { AppError, assert } from '../errors.js';
import { playOriginalCrash } from './original-crash-engine.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toRound(row, duplicate = false) {
  return {
    roundId: row.id,
    requestId: row.request_id,
    gameCode: row.game_code,
    mode: 'DEMO',
    bet: Number(row.bet),
    targetMultiplierBp: Number(row.target_multiplier_bp),
    payout: Number(row.payout),
    result: row.result,
    createdAt: row.created_at,
    duplicate
  };
}

export async function playOriginalCrashForMember(memberId, input = {}, { transaction = tx, play = playOriginalCrash } = {}) {
  assert(typeof memberId === 'string' && UUID_PATTERN.test(memberId),
    401, 'Sesi member tidak valid.', 'CASINO_MEMBER_INVALID');
  const requestId = String(input.requestId || '').trim();
  assert(UUID_PATTERN.test(requestId), 400, 'requestId harus berupa UUID.', 'CASINO_REQUEST_ID_INVALID');
  const bet = input.bet;
  const targetMultiplierBp = input.targetMultiplierBp;
  assert(Number.isSafeInteger(bet) && bet >= 1 && bet <= 10000,
    400, 'Taruhan demo harus berupa bilangan bulat 1–10000.', 'CASINO_CRASH_BET_INVALID');
  assert(Number.isSafeInteger(targetMultiplierBp) && targetMultiplierBp >= 101 && targetMultiplierBp <= 100000,
    400, 'Target cashout harus 1.01x–10.00x.', 'CASINO_CRASH_TARGET_INVALID');

  return transaction(async client => {
    const existing = await client.query(
      `SELECT id,member_id,request_id,game_code,bet,target_multiplier_bp,payout,result,created_at
       FROM casino_original_crash_rounds WHERE member_id=$1 AND request_id=$2 FOR UPDATE`,
      [memberId, requestId]
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (Number(row.bet) !== bet || Number(row.target_multiplier_bp) !== targetMultiplierBp) {
        throw new AppError(409, 'requestId sudah digunakan dengan parameter berbeda.', 'IDEMPOTENCY_CONFLICT');
      }
      return toRound(row, true);
    }

    const result = play({ bet, targetMultiplierBp });
    const inserted = await client.query(
      `INSERT INTO casino_original_crash_rounds
        (id,member_id,request_id,game_code,mode,bet,target_multiplier_bp,payout,result)
       VALUES($1,$2,$3,$4,'DEMO',$5,$6,$7,$8::jsonb)
       ON CONFLICT(member_id,request_id) DO NOTHING
       RETURNING id,member_id,request_id,game_code,bet,target_multiplier_bp,payout,result,created_at`,
      [randomUUID(), memberId, requestId, result.gameCode, bet, targetMultiplierBp, result.payout, JSON.stringify(result)]
    );
    if (inserted.rows[0]) return toRound(inserted.rows[0], false);

    const raced = await client.query(
      `SELECT id,member_id,request_id,game_code,bet,target_multiplier_bp,payout,result,created_at
       FROM casino_original_crash_rounds WHERE member_id=$1 AND request_id=$2 FOR UPDATE`,
      [memberId, requestId]
    );
    const row = raced.rows[0];
    if (!row) throw new AppError(500, 'Ronde Crash tidak dapat dipastikan.', 'CASINO_CRASH_ROUND_UNAVAILABLE');
    if (Number(row.bet) !== bet || Number(row.target_multiplier_bp) !== targetMultiplierBp) {
      throw new AppError(409, 'requestId sudah digunakan dengan parameter berbeda.', 'IDEMPOTENCY_CONFLICT');
    }
    return toRound(row, true);
  });
}
