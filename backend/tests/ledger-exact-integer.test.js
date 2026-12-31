import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedgerInteger, formatLedgerInteger, assertSafeBalance } from '../src/ledger-int.js';

test('parse', () => {
  assert.equal(parseLedgerInteger(1000), 1000n);
  assert.equal(parseLedgerInteger('9007199254740991'), 9007199254740991n);
  assert.equal(parseLedgerInteger('9007199254740993'), 9007199254740993n);
  assert.throws(() => parseLedgerInteger(12.34));
  assert.throws(() => parseLedgerInteger('abc'));
  assert.equal(formatLedgerInteger(1000n), '1000');
  assert.throws(() => assertSafeBalance(9007199254740992n));
});
