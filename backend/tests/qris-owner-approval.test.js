import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:pass@localhost/db',
  REDIS_URL: 'redis://localhost:6379',
  MEMBER_PROXY_SECRET: 'm'.repeat(48),
  ADMIN_PROXY_SECRET: 'a'.repeat(48),
  OPS_INTERNAL_SECRET: 'o'.repeat(48),
  SESSION_HMAC_KEY: 's'.repeat(48),
  API_KEY_PEPPER: 'p'.repeat(48),
  MFA_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 7).toString('base64')
});

const { __qris } = await import('../src/qris.js');

test('QRIS provider-paid status waits for Owner approval before showing credited balance', () => {
  assert.deepEqual(__qris.qrisMemberStatus('PAID', 'PENDING'), {
    status: 'AWAITING_OWNER_APPROVAL',
    balanceCredited: false
  });
  assert.deepEqual(__qris.qrisMemberStatus('PAID', 'AWAITING_SECOND_APPROVAL'), {
    status: 'AWAITING_OWNER_APPROVAL',
    balanceCredited: false
  });
  assert.deepEqual(__qris.qrisMemberStatus('PAID', 'APPROVED'), {
    status: 'PAID',
    balanceCredited: true
  });
  assert.deepEqual(__qris.qrisMemberStatus('EXPIRED', 'PENDING'), {
    status: 'EXPIRED',
    balanceCredited: false
  });
  assert.deepEqual(__qris.qrisMemberStatus('PAID', 'REJECTED'), {
    status: 'REJECTED',
    balanceCredited: false
  });
});

test('QRIS provider notification records confirmation but never posts a ledger credit', async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rowCount: 1, rows: [] };
    }
  };
  const order = {
    id: 'qris-order-id',
    wallet_request_id: 'wallet-request-id',
    provider_code: 'DANA'
  };
  const payload = { partnerReferenceNo: 'GSTR-qris-order-id', status: 'SUCCESS' };

  await __qris.recordQrisProviderPayment(client, order, 'GSTR-qris-order-id', payload);

  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /UPDATE wallet_requests/);
  assert.match(calls[0].sql, /provider_status='CONFIRMED'/);
  assert.doesNotMatch(calls[0].sql, /status='APPROVED'/);
  assert.doesNotMatch(calls[0].sql, /SETTLED/);
  assert.deepEqual(calls[0].values, ['DANA', 'GSTR-qris-order-id', 'wallet-request-id']);

  assert.match(calls[1].sql, /UPDATE qris_deposit_orders/);
  assert.match(calls[1].sql, /status='PAID'/);
  assert.deepEqual(calls[1].values, [
    'qris-order-id',
    JSON.stringify(payload)
  ]);
  assert.ok(calls.every(call => !/ledger_transactions|ledger_entries|ledger_accounts/i.test(call.sql)));
});
