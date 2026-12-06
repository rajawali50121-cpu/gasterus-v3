import { assert } from './errors.js';

export function assertOwnerDepositApproval(session,requestType){
  if(String(requestType||'').toUpperCase()!=='DEPOSIT')return;
  assert(session?.roles?.includes('OWNER'),403,
    'Hanya Owner yang dapat menyetujui atau menolak deposit.','OWNER_APPROVAL_REQUIRED');
}
