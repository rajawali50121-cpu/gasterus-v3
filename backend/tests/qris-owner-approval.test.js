import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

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

const { __qris, handleQrisNotify } = await import('../src/qris.js');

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

test('manual QRIS respects its configured amount limits and requires a merchant image', () => {
  const method = { qr_image: '/assets/qris-barcode.png', min_amount: 10000, max_amount: 20000000 };
  assert.equal(__qris.manualQrImageForDeposit(10000, method, null), '/assets/qris-barcode.png');
  assert.equal(__qris.manualQrImageForDeposit(20000000, method, null), '/assets/qris-barcode.png');
  assert.throws(() => __qris.manualQrImageForDeposit(9999, method, null),
    error => error.code === 'QRIS_MANUAL_AMOUNT_OUT_OF_RANGE');
  assert.throws(() => __qris.manualQrImageForDeposit(20000001, method, null),
    error => error.code === 'QRIS_MANUAL_AMOUNT_OUT_OF_RANGE');
  assert.throws(() => __qris.manualQrImageForDeposit(25000, { ...method, qr_image: null }, null),
    error => error.code === 'QRIS_MANUAL_NOT_CONFIGURED');
});

test('QRIS images are separated by mode: provider-specific AUTO versus merchant-static MANUAL', () => {
  const providerImage = 'https://provider.example.test/qris/order-123.png';
  const merchantImage = '/assets/qris-barcode.png';
  assert.equal(__qris.qrisImageForMode('AUTO', providerImage, merchantImage), providerImage);
  assert.equal(__qris.qrisImageForMode('AUTO', '', merchantImage), null);
  assert.equal(__qris.qrisImageForMode('MANUAL', providerImage, merchantImage), merchantImage);
  assert.equal(__qris.qrisImageForMode('MANUAL', providerImage, null), null);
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


const webhookSecret = 'unit-test-qris-webhook-secret';

function signedQrisPayload(payload, secret = webhookSecret) {
  const raw = Buffer.from(JSON.stringify(payload));
  return {
    raw,
    signature: createHmac('sha256', secret).update(raw).digest('hex')
  };
}

function qrisWebhookHarness(order) {
  const calls = [];
  const effects = { money: [], notifications: [], audits: [], transactions: 0 };
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes('FROM qris_deposit_orders o JOIN wallet_requests w')) {
        return { rowCount: 1, rows: order ? [{ ...order }] : [] };
      }
      return { rowCount: 1, rows: [] };
    }
  };
  const dependencies = {
    secret: webhookSecret,
    transaction: async callback => {
      effects.transactions += 1;
      return callback(client);
    },
    recordMoneyEvent: async (_client, event) => effects.money.push(event),
    createMemberNotification: async (_client, notification) => effects.notifications.push(notification),
    audit: async entry => effects.audits.push(entry)
  };
  return { calls, effects, dependencies };
}

const pendingQrisOrder = {
  id: 'qris-order-id',
  wallet_request_id: 'wallet-request-id',
  member_id: 'member-id',
  provider_code: 'DANA',
  provider_ref: 'GSTR-qris-order-id',
  currency: 'IDR',
  amount: 25000,
  status: 'WAITING',
  settle_mode: 'AUTO',
  w_status: 'PENDING'
};

const successfulQrisPayload = {
  partnerReferenceNo: 'GSTR-qris-order-id',
  amount: { value: '25000' },
  status: 'SUCCESS'
};

test('valid QRIS webhook records payment and waits for Owner approval without crediting ledger', async () => {
  const harness = qrisWebhookHarness(pendingQrisOrder);
  const signed = signedQrisPayload(successfulQrisPayload);

  const result = await handleQrisNotify(signed.raw, { 'x-signature': signed.signature }, harness.dependencies);

  assert.deepEqual(result, { ok: true, awaitingOwnerApproval: true, balanceCredited: false });
  assert.equal(harness.effects.transactions, 1);
  assert.equal(harness.calls.filter(call => /UPDATE wallet_requests|UPDATE qris_deposit_orders/.test(call.sql)).length, 2);
  assert.ok(harness.calls.every(call => !/ledger_transactions|ledger_entries|ledger_accounts/i.test(call.sql)));
  assert.equal(harness.effects.money.length, 1);
  assert.equal(harness.effects.money[0].eventType, 'DEPOSIT_PAYMENT_CONFIRMED');
  assert.equal(harness.effects.money[0].metadata.providerRef, pendingQrisOrder.provider_ref);
  assert.equal(harness.effects.notifications.length, 1);
  assert.match(harness.effects.notifications[0].message, /menunggu persetujuan Owner/);
  assert.equal(harness.effects.notifications[0].metadata.balanceCredited, false);
  assert.equal(harness.effects.audits.length, 1);
  assert.equal(harness.effects.audits[0].details.providerRef, pendingQrisOrder.provider_ref);
  assert.equal(harness.effects.audits[0].details.balanceCredited, false);
});

test('QRIS webhook rejects an invalid signature before opening a transaction', async () => {
  const harness = qrisWebhookHarness(pendingQrisOrder);
  const signed = signedQrisPayload(successfulQrisPayload);

  await assert.rejects(
    handleQrisNotify(signed.raw, { 'x-signature': 'invalid-signature' }, harness.dependencies),
    error => error.status === 401 && error.code === 'QRIS_SIGNATURE_INVALID'
  );
  assert.equal(harness.effects.transactions, 0);
  assert.equal(harness.calls.length, 0);
});

test('QRIS webhook rejects an amount mismatch without recording payment or crediting balance', async () => {
  const harness = qrisWebhookHarness(pendingQrisOrder);
  const signed = signedQrisPayload({ ...successfulQrisPayload, amount: { value: '26000' } });

  await assert.rejects(
    handleQrisNotify(signed.raw, { 'x-signature': signed.signature }, harness.dependencies),
    error => error.status === 409 && error.code === 'PAYMENT_EVENT_AMOUNT_MISMATCH'
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.effects.money.length, 0);
  assert.equal(harness.effects.notifications.length, 0);
  assert.equal(harness.effects.audits.length, 0);
});

test('duplicate QRIS webhook is idempotent and creates no second money event', async () => {
  const harness = qrisWebhookHarness({ ...pendingQrisOrder, status: 'PAID' });
  const signed = signedQrisPayload(successfulQrisPayload);

  const result = await handleQrisNotify(signed.raw, { 'x-signature': signed.signature }, harness.dependencies);

  assert.deepEqual(result, { ok: true, duplicate: true });
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.effects.money.length, 0);
  assert.equal(harness.effects.notifications.length, 0);
  assert.equal(harness.effects.audits.length, 0);
});

test('QRIS webhook cannot accept a callback for a manual-mode order', async () => {
  const harness = qrisWebhookHarness({ ...pendingQrisOrder, settle_mode: 'MANUAL' });
  const signed = signedQrisPayload(successfulQrisPayload);

  await assert.rejects(
    handleQrisNotify(signed.raw, { 'x-signature': signed.signature }, harness.dependencies),
    error => error.status === 409 && error.code === 'QRIS_ORDER_NOT_PROVIDER_MANAGED'
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.effects.money.length, 0);
  assert.equal(harness.effects.notifications.length, 0);
  assert.equal(harness.effects.audits.length, 0);
});

test('QRIS webhook cannot revive or credit a rejected wallet request', async () => {
  const harness = qrisWebhookHarness({ ...pendingQrisOrder, w_status: 'REJECTED' });
  const signed = signedQrisPayload(successfulQrisPayload);

  await assert.rejects(
    handleQrisNotify(signed.raw, { 'x-signature': signed.signature }, harness.dependencies),
    error => error.status === 409 && error.code === 'QRIS_WALLET_REQUEST_NOT_PENDING'
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.effects.money.length, 0);
  assert.equal(harness.effects.notifications.length, 0);
  assert.equal(harness.effects.audits.length, 0);
});
