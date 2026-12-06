import test from 'node:test';
import assert from 'node:assert/strict';
import { assertOwnerDepositApproval } from '../src/wallet-approval-policy.js';

test('only Owner can approve or reject deposits', () => {
  assert.doesNotThrow(() => assertOwnerDepositApproval({ roles: ['OWNER'] }, 'DEPOSIT'));
  assert.throws(
    () => assertOwnerDepositApproval({ roles: ['FINANCE'] }, 'DEPOSIT'),
    error => error.status === 403 && error.code === 'OWNER_APPROVAL_REQUIRED'
  );
  assert.throws(
    () => assertOwnerDepositApproval({ roles: ['SUPPORT'] }, 'DEPOSIT'),
    error => error.status === 403 && error.code === 'OWNER_APPROVAL_REQUIRED'
  );
});

test('non-deposit wallet review remains governed by existing wallet permissions', () => {
  assert.doesNotThrow(() => assertOwnerDepositApproval({ roles: ['FINANCE'] }, 'WITHDRAW'));
});
