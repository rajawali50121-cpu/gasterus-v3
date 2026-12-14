import { timingSafeEqual, randomUUID } from 'node:crypto';
import { config } from './config.js';
import { query, tx } from './db.js';
import { AppError } from './errors.js';
import { memberAccount, postTransfer, SYSTEM_ACCOUNTS } from './ledger.js';
import { MONEY_CURRENCY } from './money.js';
import { logger } from './logger.js';

const PROVIDER_CODE = 'BETNEX';
const BETNEX_DIRECT_PATHS = new Set(['/casino/getgameurl', '/casino/filterproviders', '/casino/filtergames']);
const betnexCatalogCache = new Map();
const FRACTIONAL_CALLBACK_POLICY = String(process.env.BETNEX_CALLBACK_FRACTIONAL_POLICY || 'reject').trim().toLowerCase();
const clean = (value, max = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const BETNEX_ALIAS_PREFIX = 'gx';
const BETNEX_ALIAS_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const BETNEX_ALIAS_LENGTH = 26;

export function buildBetnexMemberAlias(memberId) {
  const hex = String(memberId ?? '').replace(/-/g, '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hex)) throw new AppError(400, 'Sesi member tidak valid.', 'CASINO_MEMBER_INVALID');
  let value = BigInt('0x' + hex);
  let encoded = '';
  for (let i = 0; i < BETNEX_ALIAS_LENGTH; i += 1) {
    encoded = BETNEX_ALIAS_ALPHABET[Number(value & 31n)] + encoded;
    value >>= 5n;
  }
  if (value !== 0n) throw new AppError(400, 'ID member tidak dapat dipetakan.', 'CASINO_MEMBER_INVALID');
  return BETNEX_ALIAS_PREFIX + encoded;
}

function memberIdFromBetnexAlias(alias) {
  const value = String(alias ?? '').trim().toLowerCase();
  if (!/^gx[0-9a-hjkmnp-tv-z]{26}$/.test(value)) return null;
  let decoded = 0n;
  for (const char of value.slice(BETNEX_ALIAS_PREFIX.length)) {
    decoded = (decoded << 5n) | BigInt(BETNEX_ALIAS_ALPHABET.indexOf(char));
  }
  if (decoded > ((1n << 128n) - 1n)) return null;
  const hex = decoded.toString(16).padStart(32, '0');
  return hex.slice(0,8) + '-' + hex.slice(8,12) + '-' + hex.slice(12,16) + '-' + hex.slice(16,20) + '-' + hex.slice(20);
}

export function betnexWalletStatus() {
  const testLaunchReady = Boolean(config.betnexTestMode && config.betnexTestLaunchEnabled && config.betnexApiKey);
  const realMoneyReady = Boolean(config.betnexRealMoneyEnabled && config.betnexApiKey && config.betnexCallbackKey);
  const launchMode = testLaunchReady ? 'TEST' : (realMoneyReady ? 'REAL' : 'REAL_NOT_CONFIGURED');
  return {
    launchMode,
    realMoneyEnabled: launchMode === 'REAL',
    testLaunchEnabled: launchMode === 'TEST',
    protocolVerified: Boolean(config.betnexProtocolVerified && (!config.betnexRequiresProductionSecurity || config.betnexProductionEncryptionReady)),
    productionEncryptionReady: Boolean(config.betnexProductionEncryptionReady),
    callbackIpAllowlistConfigured: config.betnexCallbackAllowedIps.length > 0,
    directApiConfigured: Boolean(config.betnexApiKey),
    callbackKeyConfigured: Boolean(config.betnexCallbackKey),
    callbackPath: '/api/member/casino/callback',
    currency: MONEY_CURRENCY,
    catalogCurrency: config.betnexCatalogCurrency
  };
}

const normalizeCallbackIp = value => {
  const ip = String(value || '').trim().toLowerCase();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
};

export function betnexCallbackSourceIp(request) {
  const peerIp = normalizeCallbackIp(request?.socket?.remoteAddress || request?.connection?.remoteAddress);
  if (!config.betnexRequiresProductionSecurity) return peerIp || 'test';
  if (!peerIp) return null;

  let sourceIp = peerIp;
  if (config.betnexTrustedProxyIps.includes(peerIp)) {
    const forwarded = request?.headers?.[config.betnexForwardedIpHeader];
    if (typeof forwarded !== 'string' || forwarded.includes(',')) return null;
    sourceIp = normalizeCallbackIp(forwarded);
  }
  if (!config.betnexCallbackAllowedIps.includes(sourceIp)) return null;
  return sourceIp;
}

export function buildBetnexLaunchRequest(member, input = {}, balance, currency = MONEY_CURRENCY) {
  const gameId = clean(input.gameId, 80);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(gameId)) throw new AppError(400, 'Game tidak valid.', 'CASINO_GAME_INVALID');
  const memberAlias = buildBetnexMemberAlias(member?.id);
  if (!Number.isSafeInteger(balance) || balance < 0) throw new AppError(409, 'Saldo member tidak valid untuk sesi game.', 'CASINO_BALANCE_INVALID');
  const platform = Number(input.platform || 1);
  if (![1, 2].includes(platform)) throw new AppError(400, 'Platform tidak valid.', 'CASINO_PLATFORM_INVALID');
  return {
    username: memberAlias,
    gameId,
    money: balance,
    lang: 'en',
    home_url: 'https://gasterus.fun',
    platform,
    currency
  };
}

async function betnexDirectRequest(path, { params = {}, body = null, fetchImpl = fetch } = {}) {
  if (!BETNEX_DIRECT_PATHS.has(path)) throw new AppError(400, 'Endpoint Betnex tidak diizinkan.', 'BETNEX_PATH_INVALID');
  if (!config.betnexApiKey) throw new AppError(503, 'BETNEX_API_KEY belum dikonfigurasi.', 'BETNEX_API_KEY_MISSING');
  const method = body === null ? 'GET' : 'POST';
  const url = new URL(`${config.betnexBaseUrl}${path.slice('/casino'.length)}`);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  const cacheKey = method === 'GET' ? url.toString() : null;
  const cached = cacheKey ? betnexCatalogCache.get(cacheKey) : null;
  if (cached && Date.now() - cached.at < 86400000) return cached.payload;
  const controller = new AbortController();
  const minimumTimeout = 10000;
  const timeout = setTimeout(() => controller.abort(), Math.max(minimumTimeout, Number(config.rapidApiCasinoTimeoutMs) || 12000));
  try {
    const response = await fetchImpl(url.toString(), {
      method,
      headers: { 'x-betnex-key': config.betnexApiKey, accept: 'application/json', ...(body === null ? {} : { 'content-type': 'application/json' }) },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal
    });
    const responseText = await response.text();
    let payload;
    try {
      payload = responseText ? JSON.parse(responseText) : null;
    } catch {
      throw new AppError(502, 'Betnex mengembalikan respons non-JSON.', 'BETNEX_RESPONSE_INVALID');
    }
    if (!response.ok || payload?.success === false) {
      logger.error('Betnex direct API error', { path, status: response.status, code: payload?.code || null });
      throw new AppError(502, clean(payload?.message || payload?.msg, 160) || 'Betnex API gagal.', 'BETNEX_UPSTREAM_ERROR');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AppError(502, 'Format respons Betnex tidak valid.', 'BETNEX_RESPONSE_INVALID');
    }
    if (cacheKey) {
      if (betnexCatalogCache.size > 200) betnexCatalogCache.clear();
      betnexCatalogCache.set(cacheKey, { payload, at: Date.now() });
    }
    return payload;
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error('Betnex direct request failed', { path, error: error?.message || 'fetch-failed' });
    throw new AppError(502, 'Betnex API tidak dapat dihubungi.', 'BETNEX_UPSTREAM_UNAVAILABLE');
  } finally {
    clearTimeout(timeout);
  }
}

export async function betnexProvidersForCurrency(currency = MONEY_CURRENCY, fetchImpl = fetch) {
  const payload = await betnexDirectRequest('/casino/filterproviders', { params: { currency }, fetchImpl });
  const providers = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.providers) ? payload.providers : null;
  if (!providers) throw new AppError(502, 'Format katalog provider Betnex tidak valid.', 'BETNEX_RESPONSE_INVALID');
  return providers.filter(item => Number(item?.status) === 1 && clean(item?.code, 60) && clean(item?.name, 120));
}

export async function betnexGamesForCurrency(provider, currency = MONEY_CURRENCY, fetchImpl = fetch) {
  const code = clean(provider, 60).toUpperCase();
  if (!code) throw new AppError(400, 'Provider wajib dipilih.', 'CASINO_PROVIDER_REQUIRED');
  const payload = await betnexDirectRequest('/casino/filtergames', { params: { providercode: code, currency }, fetchImpl });
  const games = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.games) ? payload.games : null;
  if (!games) throw new AppError(502, 'Format katalog game Betnex tidak valid.', 'BETNEX_RESPONSE_INVALID');
  return games.filter(item => Number(item?.status) === 1 && clean(item?.game_uid, 80) && clean(item?.game_name, 80));
}

function normalizeLaunch(payload, mode = 'REAL') {
  if (payload?.success === false || payload?.code !== 0) {
    throw new AppError(502, clean(payload?.message || payload?.msg, 180) || 'Betnex menolak sesi game.', 'BETNEX_LAUNCH_REJECTED');
  }
  const gameUrl = clean(payload?.payload?.game_launch_url || payload?.game_launch_url, 2000);
  let parsed;
  try { parsed = new URL(gameUrl); } catch {}
  if (!parsed || parsed.protocol !== 'https:') throw new AppError(502, 'Betnex tidak mengembalikan URL game HTTPS yang valid.', 'BETNEX_LAUNCH_URL_INVALID');
  const expiresIn = Number(payload?.payload?.expires_in || payload?.expires_in);
  return { gameUrl: parsed.toString(), mode, expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 60 };
}

export async function launchBetnexGame(member, input = {}, fetchImpl = fetch, { transaction = tx } = {}) {
  const testMode = Boolean(config.betnexTestMode && config.betnexTestLaunchEnabled);
  if (!testMode && config.betnexRequiresProductionSecurity && !config.betnexProductionEncryptionReady) {
    throw new AppError(503, 'Enkripsi produksi Betnex belum diimplementasikan dan diverifikasi.', 'BETNEX_ENCRYPTION_NOT_READY');
  }
  if (!testMode && !config.betnexRealMoneyEnabled) throw new AppError(503, 'Mode saldo nyata casino belum diaktifkan.', 'BETNEX_REAL_MONEY_DISABLED');
  if (!config.betnexApiKey || (!testMode && !config.betnexCallbackKey)) throw new AppError(503, 'Kredensial Betnex atau callback belum dikonfigurasi.', 'BETNEX_WALLET_NOT_CONFIGURED');
  let body;
  if (testMode) {
    // Sandbox launches use a fixed test balance; never expose or send the member's IDR ledger balance.
    body = buildBetnexLaunchRequest(member, input, config.betnexTestBalance, config.betnexCatalogCurrency);
  } else {
    const account = await transaction(client => memberAccount(client, member?.id));
    if (account.status !== 'ACTIVE') throw new AppError(409, 'Akun saldo tidak aktif.', 'LEDGER_ACCOUNT_INACTIVE');
    body = buildBetnexLaunchRequest(member, input, Number(account.current_balance), MONEY_CURRENCY);
  }
  try {
    const payload = await betnexDirectRequest('/casino/getgameurl', { body, fetchImpl });
    return normalizeLaunch(payload, testMode ? 'TEST' : 'REAL');
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error('Betnex direct launch request failed', { error: error?.message || 'fetch-failed' });
    throw new AppError(502, 'Betnex tidak dapat dihubungi.', 'BETNEX_UPSTREAM_UNAVAILABLE');
  }
}

function response(status, success, handle, money, message) {
  return { status, body: { success, msg: message, handle, money: Number.isSafeInteger(money) ? money : 0 } };
}
function redactCallbackPayload(value) {
  if (Array.isArray(value)) return value.map(redactCallbackPayload);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, /api[_-]?key|secret|token/i.test(key) ? '[REDACTED]' : redactCallbackPayload(item)]
    ));
  }
  return value;
}
async function insertBetnexCallbackLog(record) {
  await query(
    `INSERT INTO casino_callback_logs
      (id,provider_code,received_at,http_status,outcome,request_payload,response_payload,retain_until)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8)`,
    [
      randomUUID(),
      PROVIDER_CODE,
      record.receivedAt,
      record.httpStatus,
      record.outcome,
      JSON.stringify(record.requestPayload),
      JSON.stringify(record.responsePayload),
      record.retainUntil
    ]
  );
}
export function recordBetnexCallbackLog(payload, result, { insert = insertBetnexCallbackLog } = {}) {
  const receivedAt = new Date();
  const responsePayload = result?.body ?? result ?? {};
  const record = {
    receivedAt,
    httpStatus: Number.isInteger(result?.status) ? result.status : 200,
    outcome: responsePayload?.handle === true
      ? (/duplikat/i.test(String(responsePayload?.msg || '')) ? 'DUPLICATE' : 'SUCCESS')
      : 'FAILURE',
    requestPayload: redactCallbackPayload(payload ?? {}),
    responsePayload: redactCallbackPayload(responsePayload),
    retainUntil: new Date(receivedAt.getTime() + 90 * 24 * 60 * 60 * 1000)
  };
  void Promise.resolve().then(() => insert(record)).catch(error => {
    logger.error('Betnex callback audit log insert failed', { code: error?.code || 'CALLBACK_LOG_FAILED' });
  });
}
function constantTimeSecretMatch(input, expected) {
  const provided = Buffer.from(String(input ?? ''));
  const stored = Buffer.from(String(expected ?? ''));
  return provided.length > 0 && provided.length === stored.length && timingSafeEqual(provided, stored);
}
function validAmount(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function validLedgerAmount(value) {
  return Number.isSafeInteger(value);
}
function duplicateCallbackResponse(currentBalance) {
  return response(200, true, true, currentBalance, 'Callback duplikat sudah diproses.');
}
async function knownMemberBalance(memberAccountCode, transaction) {
  const memberId = memberIdFromBetnexAlias(memberAccountCode);
  if (!memberId) return 0;
  try {
    return await transaction(async client => {
      const { rows } = await client.query(
        `SELECT id,status FROM users WHERE id=$1::uuid LIMIT 1`,
        [memberId]
      );
      if (!rows[0]) return 0;
      const account = await memberAccount(client, rows[0].id);
      return Number(account.current_balance) || 0;
    });
  } catch (error) {
    logger.error('Betnex callback balance lookup failed', { code: error?.code || 'CALLBACK_FAILED' });
    return 0;
  }
}

async function processBetnexCallbackCore(payload, { transaction = tx, transfer = postTransfer, providerCode = PROVIDER_CODE } = {}) {
  if (!config.betnexRealMoneyEnabled || !config.betnexCallbackKey) {
    return response(500, false, false, 0, 'Betnex wallet callback belum diaktifkan.');
  }
  if (providerCode !== PROVIDER_CODE) {
    logger.warn('Betnex callback rejected', { reason: 'unknown-provider' });
    return response(400, false, false, 0, 'Provider casino tidak dikenal.');
  }
  const memberAccountCode = clean(payload?.member_account, 32).toLowerCase();
  const resolvedMemberUuid = memberIdFromBetnexAlias(memberAccountCode);
  if (!constantTimeSecretMatch(payload?.api_key, config.betnexCallbackKey)) {
    logger.warn('Betnex callback rejected', { reason: 'invalid-key' });
    return response(400, false, false, 0, 'Callback key tidak valid.');
  }

  const serialNumber = clean(payload?.serial_number, 160);
  const gameUid = clean(payload?.game_uid, 100);
  const gameRound = clean(payload?.game_round, 160);
  const currency = clean(payload?.currency_code, 3).toUpperCase();
  const betAmount = payload?.bet_amount;
  const winAmount = payload?.win_amount;
  const netAmount = winAmount - betAmount;
  if (!validAmount(betAmount) || !validAmount(winAmount) ||
      !validLedgerAmount(netAmount) || !validLedgerAmount(betAmount) || !validLedgerAmount(winAmount)) {
    const policy = FRACTIONAL_CALLBACK_POLICY === 'warn' ? 'warn' : 'reject';
    logger[policy === 'warn' ? 'warn' : 'error']('Betnex callback rejected: fractional or out-of-range amount', { policy });
    // TODO (menunggu keputusan Betnex): confirm callback amount precision and ledger unit before enabling any fractional conversion.
    return response(400, false, false, await knownMemberBalance(memberAccountCode, transaction), 'Nominal callback tidak valid.');
  }
  if (!resolvedMemberUuid || !serialNumber || !gameUid || !gameRound) {
    return response(400, false, false, 0, 'Payload callback tidak valid.');
  }
  if (currency !== MONEY_CURRENCY) {
    return response(400, false, false, await knownMemberBalance(memberAccountCode, transaction), 'Mata uang callback tidak valid.');
  }

  let resolvedMemberId = null;
  let resolvedBalance = 0;
  try {
    return await transaction(async client => {
      await client.query("SET LOCAL lock_timeout = '200ms'");
      await client.query("SET LOCAL statement_timeout = '300ms'");
      const callbackKey = `${providerCode}:${memberAccountCode}:${gameUid}:${gameRound}:${serialNumber}`;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [callbackKey]);
      const userResult = await client.query(
        `SELECT id,status FROM users WHERE id=$1::uuid LIMIT 1`,
        [resolvedMemberUuid]
      );
      const user = userResult.rows[0];
      if (!user) return response(400, false, false, 0, 'Akun member tidak ditemukan atau tidak aktif.');
      resolvedMemberId = user.id;
      const account = await memberAccount(client, user.id, true);
      resolvedBalance = Number(account.current_balance);
      if (user.status !== 'ACTIVE') return response(400, false, false, resolvedBalance, 'Akun member tidak ditemukan atau tidak aktif.');
      if (account.status !== 'ACTIVE') return response(400, false, false, resolvedBalance, 'Akun saldo tidak aktif.');
      if (!Number.isSafeInteger(resolvedBalance + netAmount)) {
        return response(400, false, false, resolvedBalance, 'Nominal callback tidak valid.');
      }

      await client.query(
        `INSERT INTO casino_game_rounds(id,member_id,provider_code,game_uid,game_round,currency_code,game_mapping_status)
         VALUES($1,$2,$3,$4,$5,$6,'UNMAPPED') ON CONFLICT(member_id,provider_code,game_uid,game_round) DO NOTHING`,
        [randomUUID(), user.id, PROVIDER_CODE, gameUid, gameRound, currency]
      );
      const roundResult = await client.query(
        `SELECT id FROM casino_game_rounds WHERE member_id=$1 AND provider_code=$2 AND game_uid=$3 AND game_round=$4 FOR UPDATE`,
        [user.id, PROVIDER_CODE, gameUid, gameRound]
      );
      const round = roundResult.rows[0];
      if (!round) throw new AppError(500, 'Round casino tidak dapat disiapkan.', 'CASINO_ROUND_UNAVAILABLE');

      const duplicate = await client.query(
        `SELECT id FROM casino_callback_events
         WHERE member_id=$1 AND provider_code=$2 AND game_uid=$3 AND game_round=$4 AND serial_number=$5`,
        [user.id, providerCode, gameUid, gameRound, serialNumber]
      );
      if (duplicate.rows[0]) return duplicateCallbackResponse(Number(account.current_balance));

      const sanitizedPayload = { member_account: memberAccountCode, game_uid: gameUid, game_round: gameRound, currency_code: currency, serial_number: serialNumber, bet_amount: betAmount, win_amount: winAmount };
      const eventInsert = await client.query(
        `INSERT INTO casino_callback_events(id,provider_code,serial_number,member_id,game_round_id,game_uid,game_round,bet_amount,win_amount,currency_code,payload)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
        [randomUUID(), PROVIDER_CODE, serialNumber, user.id, round.id, gameUid, gameRound, betAmount, winAmount, currency, JSON.stringify(sanitizedPayload)]
      );
      if (!eventInsert.rows[0]) {
        const raced = await client.query(
          `SELECT id FROM casino_callback_events WHERE member_id=$1 AND provider_code=$2 AND game_uid=$3 AND game_round=$4 AND serial_number=$5`,
          [user.id, providerCode, gameUid, gameRound, serialNumber]
        );
        if (!raced.rows[0]) throw new AppError(500, 'Hasil callback duplikat tidak tersedia.', 'CASINO_CALLBACK_RESULT_MISSING');
        return duplicateCallbackResponse(Number(account.current_balance));
      }

      if (netAmount !== 0) await transfer(client, {
        memberId: user.id, systemCode: SYSTEM_ACCOUNTS.CASINO_HOLD, memberDelta: netAmount,
        type: 'CASINO_ADJUSTMENT', referenceType: 'CASINO_CALLBACK',
        referenceId: `${providerCode}:${memberAccountCode}:${gameUid}:${gameRound}:${serialNumber}`,
        idempotencyKey: `betnex:${providerCode}:${memberAccountCode}:${gameUid}:${gameRound}:${serialNumber}`,
        metadata: { providerCode: PROVIDER_CODE, gameUid, gameRound, serialNumber, betAmount, winAmount, currency }
      });

      await client.query(
        `UPDATE casino_game_rounds
         SET bet_amount=bet_amount+$1,win_amount=win_amount+$2,
             processed_serials=array_append(processed_serials,$3),updated_at=now()
         WHERE id=$4`,
        [betAmount, winAmount, serialNumber, round.id]
      );
      const updatedAccount = await memberAccount(client, user.id);
      await client.query(`UPDATE casino_callback_events SET balance_after=$1,processed_at=now() WHERE id=$2`, [Number(updatedAccount.current_balance), eventInsert.rows[0].id]);
      logger.info('Betnex casino callback processed', { memberId: user.id, gameUid, gameRound, serialNumber, betAmount, winAmount, balanceAfter: Number(updatedAccount.current_balance) });
      return response(200, true, true, Number(updatedAccount.current_balance), 'Callback processed successfully.');
    });
  } catch (error) {
    if (error?.code === 'INSUFFICIENT_BALANCE' && resolvedMemberId) {
      // A syntactically valid Betnex callback could not be applied by the GASTERUS wallet.
      // Report an operation failure so the provider does not classify the callback as malformed.
      return response(500, false, false, resolvedBalance, 'Saldo member tidak dapat diperbarui.');
    }
    logger.error('Betnex casino callback processing failed', { code: error?.code || 'CALLBACK_FAILED' });
    return response(500, false, false, resolvedBalance, 'Callback belum dapat diproses.');
  }
}

export async function processBetnexCallback(payload, options = {}) {
  const { callbackLogInsert = insertBetnexCallbackLog, sourceIp, ...coreOptions } = options;
  let result;
  if (config.betnexRequiresProductionSecurity && !config.betnexProductionEncryptionReady) {
    result = response(400, false, false, 0, 'Enkripsi callback produksi Betnex belum tersedia.');
  } else try {
    result = await processBetnexCallbackCore(payload, coreOptions);
  } catch (error) {
    logger.error('Betnex callback processing failed', { code: error?.code || 'CALLBACK_FAILED' });
    result = response(500, false, false, 0, 'Callback belum dapat diproses.');
  }
  const auditPayload = sourceIp ? { ...(payload && typeof payload === 'object' ? payload : { body: payload }), _source_ip: sourceIp } : payload;
  recordBetnexCallbackLog(auditPayload, result, { insert: callbackLogInsert });
  return result;
}
