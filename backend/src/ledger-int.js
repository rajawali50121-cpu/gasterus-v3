export function parseLedgerInteger(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!/^-?\d+$/.test(trimmed)) throw new Error('LEDGER_INTEGER_INVALID');
    return BigInt(trimmed);
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('LEDGER_INTEGER_INVALID');
    if (!Number.isInteger(v)) throw new Error('LEDGER_INTEGER_INVALID');
    return BigInt(v);
  }
  throw new Error('LEDGER_INTEGER_INVALID');
}

export function formatLedgerInteger(b) {
  if (typeof b !== 'bigint') throw new Error('LEDGER_INTEGER_INVALID');
  return b.toString();
}

const MAX_SAFE = 9007199254740991n;
export function assertSafeBalance(b) {
  if (typeof b !== 'bigint') throw new Error('LEDGER_INTEGER_INVALID');
  if (b < -MAX_SAFE || b > MAX_SAFE) throw new Error('LEDGER_BALANCE_UNSAFE');
}
