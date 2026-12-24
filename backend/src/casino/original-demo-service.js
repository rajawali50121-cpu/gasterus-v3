import { query, tx } from '../db.js';
import { AppError, assert } from '../errors.js';

const RNG_VERSION = 'node:crypto.randomInt/v1';

function safeCount(value) {
  let count;
  try { count = BigInt(String(value ?? '0')); }
  catch { throw new AppError(500, 'Jumlah Free Spin tersimpan tidak valid.', 'ORIGINAL_SLOT_FREE_SPIN_COUNT_INVALID'); }
  assert(count >= 0n && count <= BigInt(Number.MAX_SAFE_INTEGER), 500,
    'Jumlah Free Spin melewati batas aman.', 'ORIGINAL_SLOT_FREE_SPIN_COUNT_INVALID');
  return Number(count);
}

function validateIdempotencyKey(value) {
  assert(
    typeof value === 'string' &&
      value.length >= 16 &&
      value.length <= 128 &&
      /^[A-Za-z0-9._:-]+$/.test(value),
    400,
    'Kunci idempotensi ronde tidak valid.',
    'ORIGINAL_CASINO_IDEMPOTENCY_KEY_INVALID'
  );
}

function readStoredResult(row) {
  const value = row?.result_payload;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(500, 'Riwayat ronde demo tersimpan dengan format tidak valid.', 'ORIGINAL_CASINO_ROUND_CORRUPT');
  }
  return value;
}

export async function getOriginalDemoSlotStatus(memberId) {
  const result = await query(
    `SELECT COALESCE(SUM(remaining_spins), 0)::text AS free_spins_remaining
       FROM public.casino_original_demo_free_spins
      WHERE member_id = $1
        AND remaining_spins > 0
        AND (expires_at IS NULL OR expires_at > now())`,
    [memberId]
  );
  return { freeSpinsRemaining: safeCount(result.rows[0]?.free_spins_remaining) };
}

/**
 * Resolves and persists one demo slot round.
 * Idempotency lock, free-spin consumption, round insert and bonus grant all
 * share one PostgreSQL transaction. No wallet or ledger is accessed.
 */
export async function createOriginalDemoSlotRound({
  memberId,
  idempotencyKey,
  requestedBetCredits,
  createRound
}) {
  assert(typeof memberId === 'string' && memberId.length > 0, 401,
    'Sesi member tidak valid.', 'MEMBER_SESSION_INVALID');
  validateIdempotencyKey(idempotencyKey);
  assert(typeof createRound === 'function', 500,
    'Mesin Slot demo tidak tersedia.', 'ORIGINAL_SLOT_ENGINE_UNAVAILABLE');

  return tx(async client => {
    // Serialize retries for the same member/key before checking or consuming entitlements.
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`casino-original-demo:${memberId}:${idempotencyKey}`]
    );

    const prior = await client.query(
      `SELECT game_code, result_payload
         FROM public.casino_original_demo_rounds
        WHERE member_id = $1 AND idempotency_key = $2`,
      [memberId, idempotencyKey]
    );
    if (prior.rowCount) {
      assert(prior.rows[0].game_code === 'GASTERUS_FORTUNE', 409,
        'Kunci idempotensi sudah digunakan untuk game lain.', 'ORIGINAL_CASINO_IDEMPOTENCY_CONFLICT');
      return readStoredResult(prior.rows[0]);
}

    const entitlement = await client.query(
      `SELECT id, bet_credits
         FROM public.casino_original_demo_free_spins
        WHERE member_id = $1
          AND remaining_spins > 0
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY expires_at ASC NULLS LAST, id ASC
        LIMIT 1
        FOR UPDATE`,
      [memberId]
    );

    const freeSpin = entitlement.rowCount > 0;
    const effectiveBetCredits = freeSpin
      ? Number(entitlement.rows[0].bet_credits)
      : requestedBetCredits;

    if (freeSpin) {
      const consumed = await client.query(
        `UPDATE public.casino_original_demo_free_spins
            SET remaining_spins = remaining_spins - 1
          WHERE id = $1 AND remaining_spins > 0
          RETURNING remaining_spins`,
        [entitlement.rows[0].id]
      );
      assert(consumed.rowCount === 1, 409,
        'Jatah Free Spin berubah. Silakan ulangi ronde.', 'ORIGINAL_SLOT_FREE_SPIN_CONFLICT');
    }

    const round = createRound({
      betCredits: effectiveBetCredits,
      freeSpin
    });

    assert(round?.mode === 'DEMO' &&
      round.currency === 'DEMO_CREDIT' &&
      typeof round.roundId === 'string' &&
      round.gameCode === 'GASTERUS_FORTUNE' &&
      round.betCredits === effectiveBetCredits &&
      Number.isSafeInteger(round.stakeCredits) && round.stakeCredits >= 0 && round.stakeCredits <= effectiveBetCredits &&
      Number.isSafeInteger(round.winCredits) && round.winCredits >= 0,
      500,
      'Mesin Slot menghasilkan ronde demo yang tidak valid.',
      'ORIGINAL_SLOT_RESULT_INVALID');

    const freeSpinsAwarded = round.freeSpinsAwarded ?? 0;
    assert(Number.isSafeInteger(freeSpinsAwarded) &&
      freeSpinsAwarded >= 0 && freeSpinsAwarded <= 5,
      500,
      'Jumlah Free Spin hasil ronde tidak valid.',
      'ORIGINAL_SLOT_FREE_SPIN_GRANT_INVALID');

    const remaining = await client.query(
      `SELECT COALESCE(SUM(remaining_spins), 0)::text AS total
         FROM public.casino_original_demo_free_spins
        WHERE member_id = $1
          AND remaining_spins > 0
          AND (expires_at IS NULL OR expires_at > now())`,
      [memberId]
    );
    const freeSpinsRemaining = safeCount(remaining.rows[0]?.total) + freeSpinsAwarded;
    assert(Number.isSafeInteger(freeSpinsRemaining), 500,
      'Jumlah Free Spin melewati batas aman.', 'ORIGINAL_SLOT_FREE_SPIN_COUNT_INVALID');

    const response = { ...round, freeSpinsRemaining };

    await client.query(
      `INSERT INTO public.casino_original_demo_rounds (
         round_id, member_id, game_code, mode, currency, idempotency_key,
         bet_credits, stake_credits, payout_credits, input_payload,
         result_payload, rng_version
       ) VALUES ($1, $2, $3, 'DEMO', 'DEMO_CREDIT', $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
      [
        round.roundId,
        memberId,
        round.gameCode,
        idempotencyKey,
        effectiveBetCredits,
        round.stakeCredits,
        Number(round.winCredits ?? round.payoutCredits ?? 0),
        JSON.stringify({ requestedBetCredits: freeSpin ? null : requestedBetCredits, freeSpin }),
        JSON.stringify(response),
        RNG_VERSION
      ]
    );

    if (Number(round.freeSpinsAwarded || 0) > 0) {
      await client.query(
        `INSERT INTO public.casino_original_demo_free_spins (
           member_id, source_round_id, bet_credits, granted_spins, remaining_spins, expires_at
         ) VALUES ($1, $2, $3, $4, $4, now() + interval '7 days')`,
        [memberId, round.roundId, effectiveBetCredits, freeSpinsAwarded]
      );
    }

    return response;
  });
}


/**
 * Shared persistence path for non-slot demo games. Every result is generated
 * server-side and committed once per member/idempotency key.
 */
export async function createOriginalDemoRound({
  memberId,
  idempotencyKey,
  gameCode,
  inputPayload,
  createRound
}) {
  assert(typeof memberId === 'string' && memberId.length > 0, 401,
    'Sesi member tidak valid.', 'MEMBER_SESSION_INVALID');
  validateIdempotencyKey(idempotencyKey);
  assert(typeof gameCode === 'string' && gameCode.length > 0 &&
    typeof createRound === 'function', 500,
    'Mesin game demo tidak tersedia.', 'ORIGINAL_CASINO_ENGINE_UNAVAILABLE');

  return tx(async client => {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`casino-original-demo:${memberId}:${idempotencyKey}`]
    );

    const prior = await client.query(
      `SELECT game_code, result_payload
         FROM public.casino_original_demo_rounds
        WHERE member_id = $1 AND idempotency_key = $2`,
      [memberId, idempotencyKey]
    );
    if (prior.rowCount) {
      assert(prior.rows[0].game_code === gameCode, 409,
        'Kunci idempotensi sudah digunakan untuk game lain.', 'ORIGINAL_CASINO_IDEMPOTENCY_CONFLICT');
      return readStoredResult(prior.rows[0]);
}

    const round = createRound();
    const stakeCredits = round?.stakeCredits ?? round?.betCredits;
    const payoutCredits = round?.payoutCredits ?? round?.winCredits ?? 0;
    assert(round?.mode === 'DEMO' &&
      typeof round.roundId === 'string' &&
      round.gameCode === gameCode &&
      round.currency === 'DEMO_CREDIT' &&
      Number.isSafeInteger(round.betCredits) && round.betCredits >= 20 && round.betCredits <= 100000 &&
      Number.isSafeInteger(stakeCredits) && stakeCredits >= 0 &&
      Number.isSafeInteger(payoutCredits) && payoutCredits >= 0,
      500,
      'Mesin game menghasilkan ronde demo yang tidak valid.',
      'ORIGINAL_CASINO_RESULT_INVALID');

    const response = { ...round };
    await client.query(
      `INSERT INTO public.casino_original_demo_rounds (
         round_id, member_id, game_code, mode, currency, idempotency_key,
         bet_credits, stake_credits, payout_credits, input_payload,
         result_payload, rng_version
       ) VALUES ($1, $2, $3, 'DEMO', 'DEMO_CREDIT', $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
      [
        round.roundId,
        memberId,
        gameCode,
        idempotencyKey,
        round.betCredits,
        stakeCredits,
        payoutCredits,
        JSON.stringify(inputPayload ?? {}),
        JSON.stringify(response),
        RNG_VERSION
      ]
    );
    return response;
  });
}
