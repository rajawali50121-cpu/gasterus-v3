import { randomUUID } from 'node:crypto';
import { AppError, assert } from './errors.js';
import { logger } from './logger.js';

const MAX_SAFE_LEDGER_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_LEDGER_INTEGER = -MAX_SAFE_LEDGER_INTEGER;

// PostgreSQL BIGINT is read as text in ledger queries so the global pg parser
// cannot round a balance before the ledger validates it.
function parseLedgerInteger(value, field) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new AppError(409, `Nilai integer ledger ${field} tidak valid.`, 'LEDGER_INTEGER_INVALID');
}

function requireSafeLedgerInteger(value, field) {
  const integer = parseLedgerInteger(value, field);
  if (integer < MIN_SAFE_LEDGER_INTEGER || integer > MAX_SAFE_LEDGER_INTEGER) {
    throw new AppError(409, `Nilai integer ledger ${field} melewati batas presisi aman.`, 'LEDGER_INTEGER_OUT_OF_RANGE');
  }
  return integer;
}

function ledgerNumber(value, field) {
  return Number(requireSafeLedgerInteger(value, field));
}

// A ledger helper receives a transaction-bound client. PostgreSQL marks that
// transaction aborted after 40P01, so retrying an individual ledger operation
// on the same client is invalid. Bubble the error to tx() so the entire
// transaction can roll back; any retry must happen outside that boundary.
async function runLedgerOperation(operationName, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error?.code === "40P01" || error?.code === "40001") {
      logger.warn(`[LEDGER] ${operationName} aborted with ${error.code}; caller must roll back the complete transaction`, {
        operation: operationName,
        code: error.code
      });
    }
    throw error;
  }
}

export const SYSTEM_ACCOUNTS={
  CLEARING:'SYSTEM:CLEARING',
  BET_HOLD:'SYSTEM:BET_HOLD',
  CASINO_HOLD:'SYSTEM:CASINO_HOLD',
  SPORTSBOOK_HOLD:'SYSTEM:SPORTSBOOK_HOLD',
  SPORTSBOOK_RISK_RESERVE:'SYSTEM:SPORTSBOOK_RISK_RESERVE',
  WITHDRAW_HOLD:'SYSTEM:WITHDRAW_HOLD',
  PRIZE_POOL:'SYSTEM:PRIZE_POOL'
};
export async function ensureSystemAccounts(client) {
  for(const code of Object.values(SYSTEM_ACCOUNTS)){
    await client.query(`INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,$2,'SYSTEM',0) ON CONFLICT(account_code) DO NOTHING`,[randomUUID(),code]);
  }
}
export async function memberAccount(client,memberId,lock=false) {
  const {rows}=await client.query(`SELECT id,owner_user_id,account_code,account_type,current_balance::text AS current_balance,currency,status,created_at,updated_at FROM ledger_accounts WHERE owner_user_id=$1 ${lock?'FOR UPDATE':''}`,[memberId]);
  if(!rows[0])throw new AppError(409,'Akun saldo tidak tersedia.','LEDGER_ACCOUNT_MISSING');
  return {...rows[0],current_balance:ledgerNumber(rows[0].current_balance,'saldo member')};
}
async function accountByCode(client,code,lock=true){
  const {rows}=await client.query(`SELECT id,account_code,current_balance::text AS current_balance FROM ledger_accounts WHERE account_code=$1 ${lock?'FOR UPDATE':''}`,[code]);
  if(!rows[0])throw new AppError(500,'Akun sistem tidak tersedia.','SYSTEM_ACCOUNT_MISSING');
  return rows[0];
}
export async function postTransfer(client,{memberId,systemCode,memberDelta,type,referenceType,referenceId,idempotencyKey=null,metadata={},actorId=null,requireSystemAvailable=false}) {
  return runLedgerOperation('postTransfer', async () => {
    assert(Number.isSafeInteger(memberDelta)&&memberDelta!==0,500,'Nilai ledger tidak valid.','LEDGER_AMOUNT_INVALID');
    await ensureSystemAccounts(client);
    // Member account is always locked before the system account to keep lock order deterministic.
    const member=await memberAccount(client,memberId,true); const system=await accountByCode(client,systemCode,true);
    const memberBefore=BigInt(member.current_balance);
    const systemBefore=requireSafeLedgerInteger(system.current_balance,'saldo akun sistem');
    const memberDeltaExact=BigInt(memberDelta);
    const memberAfter=memberBefore+memberDeltaExact;
    const systemDelta=-memberDeltaExact;
    const systemAfter=systemBefore+systemDelta;
    requireSafeLedgerInteger(memberAfter,'saldo member setelah transaksi');
    requireSafeLedgerInteger(systemAfter,'saldo akun sistem setelah transaksi');
    assert(memberAfter>=0n,409,'Saldo tidak mencukupi.','INSUFFICIENT_BALANCE');
    if(systemCode===SYSTEM_ACCOUNTS.WITHDRAW_HOLD&&memberDelta>0){assert(systemAfter>=0n,409,'Dana withdrawal yang ditahan tidak mencukupi.','WITHDRAW_HOLD_INSUFFICIENT');}else if(requireSystemAvailable){assert(systemAfter>=0n,409,'Saldo akun sistem tidak mencukupi.','SYSTEM_ACCOUNT_INSUFFICIENT');}
    const transactionId=randomUUID();
    const inserted=await client.query(`INSERT INTO ledger_transactions(id,transaction_type,reference_type,reference_id,idempotency_key,metadata,created_by)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING RETURNING id`,[transactionId,type,referenceType,String(referenceId),idempotencyKey,JSON.stringify(metadata),actorId]);
    if(!inserted.rows[0]){
      const existing=await client.query(`SELECT id FROM ledger_transactions WHERE ($1::text IS NOT NULL AND idempotency_key=$1) OR (transaction_type=$2 AND reference_type=$3 AND reference_id=$4) LIMIT 1`,[idempotencyKey,type,referenceType,String(referenceId)]);
      return {duplicate:true,transactionId:existing.rows[0]?.id,before:Number(memberBefore),after:Number(memberBefore)};
    }
    await client.query('UPDATE ledger_accounts SET current_balance=$1,updated_at=now() WHERE id=$2',[memberAfter.toString(),member.id]);
    await client.query('UPDATE ledger_accounts SET current_balance=$1,updated_at=now() WHERE id=$2',[systemAfter.toString(),system.id]);
    await client.query(`INSERT INTO ledger_entries(id,transaction_id,account_id,amount_signed,balance_before,balance_after) VALUES
      ($1,$2,$3,$4,$5,$6),($7,$2,$8,$9,$10,$11)`,[randomUUID(),transactionId,member.id,memberDeltaExact.toString(),memberBefore.toString(),memberAfter.toString(),randomUUID(),system.id,systemDelta.toString(),systemBefore.toString(),systemAfter.toString()]);
    return {transactionId,before:Number(memberBefore),after:Number(memberAfter)};
  });
}
export async function verifyLedger(client) {
  const imbalance=await client.query(`SELECT t.id transaction_id,COUNT(e.id)::int entry_count,COALESCE(SUM(e.amount_signed),0)::text AS total FROM ledger_transactions t LEFT JOIN ledger_entries e ON e.transaction_id=t.id GROUP BY t.id HAVING COUNT(e.id)<2 OR COALESCE(SUM(e.amount_signed),0)<>0 LIMIT 20`);
  const arithmetic=await client.query(`SELECT id,transaction_id,balance_before::text AS balance_before,amount_signed::text AS amount_signed,balance_after::text AS balance_after FROM ledger_entries WHERE balance_after<>balance_before+amount_signed LIMIT 20`);
  const drift=await client.query(`SELECT a.id,a.account_code,a.current_balance::text AS current_balance,COALESCE(SUM(e.amount_signed),0)::text AS calculated
    FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id GROUP BY a.id HAVING a.current_balance<>COALESCE(SUM(e.amount_signed),0) LIMIT 20`);
  return {balanced:imbalance.rowCount===0&&arithmetic.rowCount===0&&drift.rowCount===0,imbalancedTransactions:imbalance.rows,arithmeticErrors:arithmetic.rows,accountDrift:drift.rows};
}
export async function postSystemTransfer(client,{fromCode,toCode,amount,type,referenceType,referenceId,idempotencyKey=null,metadata={},actorId=null,requireFromAvailable=false}) {
  return runLedgerOperation('postSystemTransfer', async () => {
    assert(Number.isSafeInteger(amount)&&amount>0,500,'Nilai ledger tidak valid.','LEDGER_AMOUNT_INVALID');
    await ensureSystemAccounts(client);
    const codes=[fromCode,toCode].sort();const locked={};for(const code of codes)locked[code]=await accountByCode(client,code,true);
    const from=locked[fromCode],to=locked[toCode];
    const amountExact=BigInt(amount);
    const fromBefore=requireSafeLedgerInteger(from.current_balance,'saldo akun sumber');
    const toBefore=requireSafeLedgerInteger(to.current_balance,'saldo akun tujuan');
    const fromAfter=fromBefore-amountExact,toAfter=toBefore+amountExact;
    requireSafeLedgerInteger(fromAfter,'saldo akun sumber setelah transaksi');
    requireSafeLedgerInteger(toAfter,'saldo akun tujuan setelah transaksi');
    if(fromCode===SYSTEM_ACCOUNTS.WITHDRAW_HOLD)assert(fromAfter>=0n,409,'Dana withdrawal yang ditahan tidak mencukupi.','WITHDRAW_HOLD_INSUFFICIENT');
    if(requireFromAvailable)assert(fromAfter>=0n,409,'Saldo akun sumber tidak mencukupi.','SYSTEM_ACCOUNT_INSUFFICIENT');
    const transactionId=randomUUID();
    const inserted=await client.query(`INSERT INTO ledger_transactions(id,transaction_type,reference_type,reference_id,idempotency_key,metadata,created_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING RETURNING id`,[transactionId,type,referenceType,String(referenceId),idempotencyKey,JSON.stringify(metadata),actorId]);
    if(!inserted.rows[0]){
      const existing=await client.query(`SELECT id FROM ledger_transactions WHERE ($1::text IS NOT NULL AND idempotency_key=$1) OR (transaction_type=$2 AND reference_type=$3 AND reference_id=$4) LIMIT 1`,[idempotencyKey,type,referenceType,String(referenceId)]);
      return{duplicate:true,transactionId:existing.rows[0]?.id};
    }
    await client.query('UPDATE ledger_accounts SET current_balance=$1,updated_at=now() WHERE id=$2',[fromAfter.toString(),from.id]);
    await client.query('UPDATE ledger_accounts SET current_balance=$1,updated_at=now() WHERE id=$2',[toAfter.toString(),to.id]);
    await client.query(`INSERT INTO ledger_entries(id,transaction_id,account_id,amount_signed,balance_before,balance_after) VALUES($1,$2,$3,$4,$5,$6),($7,$2,$8,$9,$10,$11)`,[randomUUID(),transactionId,from.id,(-amountExact).toString(),fromBefore.toString(),fromAfter.toString(),randomUUID(),to.id,amountExact.toString(),toBefore.toString(),toAfter.toString()]);
    return{transactionId};
  });
}

/**
 * Append-only contra entries for an already-posted transaction set.
 * The caller MUST hold the parent ticket row lock and run inside tx().
 * Original ledger rows are never updated or deleted.
 */
export async function postContraEntries(client, {
  originalTransactionIds, ticketId, settlementRevisionId, actorId = null,
  reason, evidenceReference
}) {
  assert(Array.isArray(originalTransactionIds) && originalTransactionIds.length > 0 &&
    originalTransactionIds.every(id => typeof id === "string"),
    400, "Transaksi settlement asal tidak valid.", "LEDGER_CONTRA_ORIGINALS_INVALID");
  assert(typeof ticketId === "string" && typeof settlementRevisionId === "string",
    400, "Referensi reversal tidak valid.", "LEDGER_CONTRA_REFERENCE_INVALID");
  assert(typeof reason === "string" && reason.trim().length >= 30,
    400, "Alasan reversal wajib diisi.", "LEDGER_CONTRA_REASON_INVALID");
  assert(typeof evidenceReference === "string" && evidenceReference.trim().length >= 5,
    400, "Referensi bukti reversal wajib diisi.", "LEDGER_CONTRA_EVIDENCE_INVALID");

  const originals = await client.query(`
    SELECT t.id,t.transaction_type,e.id AS entry_id,e.account_id,e.amount_signed::text AS amount_signed,
           a.account_code
    FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id
    JOIN ledger_accounts a ON a.id=e.account_id
    WHERE t.id=ANY($1::uuid[])
    ORDER BY t.id,e.account_id,e.id
  `, [originalTransactionIds]);
  const foundIds = [...new Set(originals.rows.map(row => row.id))];
  assert(foundIds.length === originalTransactionIds.length, 409,
    "Sebagian transaksi settlement asal tidak ditemukan.", "LEDGER_CONTRA_ORIGINAL_NOT_FOUND");

  const alreadyReversed = await client.query(`
    SELECT DISTINCT metadata->>'reversesTransactionId' AS original_id
    FROM ledger_transactions
    WHERE transaction_type='SPORTSBOOK_SETTLEMENT_CONTRA_ENTRY'
      AND metadata->>'reversesTransactionId'=ANY($1::text[])
  `, [originalTransactionIds]);
  const reversedIds = new Set(alreadyReversed.rows.map(row => String(row.original_id)));
  const activeTransactionIds = originalTransactionIds.filter(id => !reversedIds.has(id));
  assert(activeTransactionIds.length > 0, 409,
    "Tidak ada transaksi settlement aktif yang belum di-contra.", "LEDGER_CONTRA_ALREADY_POSTED");
  const activeOriginals = await client.query(`
    SELECT t.id,t.transaction_type,e.id AS entry_id,e.account_id,e.amount_signed::text AS amount_signed,
           a.account_code
    FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id
    JOIN ledger_accounts a ON a.id=e.account_id
    WHERE t.id=ANY($1::uuid[])
    ORDER BY t.id,e.account_id,e.id
  `, [activeTransactionIds]);
  const activeFoundIds = [...new Set(activeOriginals.rows.map(row => String(row.id)))];
  assert(activeFoundIds.length === activeTransactionIds.length, 409,
    "Transaksi settlement aktif tidak ditemukan.", "LEDGER_CONTRA_ORIGINAL_NOT_FOUND");

  const accountIds = [...new Set(activeOriginals.rows.map(row => row.account_id))].sort();
  const locked = await client.query(`
    SELECT id,account_code,current_balance::text AS current_balance
    FROM ledger_accounts
    WHERE id=ANY($1::uuid[])
    ORDER BY id
    FOR UPDATE
  `, [accountIds]);
  assert(locked.rowCount === accountIds.length, 500,
    "Akun ledger untuk contra-entry tidak lengkap.", "LEDGER_CONTRA_ACCOUNT_MISSING");
  const balances = new Map(locked.rows.map(row => [
    row.id, requireSafeLedgerInteger(row.current_balance,'saldo akun contra-entry')
  ]));
  const entriesByTransaction = new Map();
  for (const row of activeOriginals.rows) {
    const group = entriesByTransaction.get(row.id) || [];
    group.push(row);
    entriesByTransaction.set(row.id, group);
  }

  const contraTransactionIds = [];
  for (const originalId of activeTransactionIds) {
    const entries = entriesByTransaction.get(originalId) || [];
    const net = entries.reduce((sum, entry) =>
      sum + parseLedgerInteger(entry.amount_signed,'nominal entry asal'), 0n);
    assert(entries.length >= 2 && net === 0n, 409,
      "Transaksi asal tidak seimbang; reversal ditolak.", "LEDGER_CONTRA_SOURCE_UNBALANCED");

    const contraId = randomUUID();
    await client.query(`
      INSERT INTO ledger_transactions(
        id,transaction_type,reference_type,reference_id,idempotency_key,metadata,created_by
      ) VALUES($1,'SPORTSBOOK_SETTLEMENT_CONTRA_ENTRY',
        'SPORTSBOOK_SETTLEMENT_REVERSAL',$2,$3,$4::jsonb,$5)
    `, [
      contraId, `${ticketId}:${originalId}`,
      `sportsbook:settlement-contra:${ticketId}:${originalId}:v1`,
      JSON.stringify({
        ticketId,settlementRevisionId,reversesTransactionId:originalId,
        reason:reason.trim(),evidenceReference:evidenceReference.trim()
      }), actorId
    ]);

    for (const entry of entries) {
      const before = balances.get(entry.account_id);
      const originalAmount = parseLedgerInteger(entry.amount_signed,'nominal entry asal');
      const delta = -originalAmount;
      const after = before + delta;
      requireSafeLedgerInteger(delta,'nominal contra-entry');
      requireSafeLedgerInteger(after,'saldo setelah contra-entry');
      assert(after >= 0n, 409,
        "Contra-entry akan membuat saldo akun negatif.",
        "LEDGER_CONTRA_BALANCE_INVALID");
      await client.query(
        "UPDATE ledger_accounts SET current_balance=$1,updated_at=now() WHERE id=$2",
        [after.toString(),entry.account_id]
      );
      await client.query(`
        INSERT INTO ledger_entries(
          id,transaction_id,account_id,amount_signed,balance_before,balance_after
        ) VALUES($1,$2,$3,$4,$5,$6)
      `, [randomUUID(),contraId,entry.account_id,delta.toString(),before.toString(),after.toString()]);
      balances.set(entry.account_id,after);
    }
    contraTransactionIds.push(contraId);
  }
  return { contraTransactionIds, reversedTransactionIds: [...activeTransactionIds], skippedAlreadyReversedTransactionIds: [...reversedIds] };
}
