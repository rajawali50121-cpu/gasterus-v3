import { assert } from "./errors.js";

export async function getQrisOrderStatus({session,orderId,queryFn,now=new Date()}={}) {
  if(!session?.userId||typeof queryFn!=="function"||!orderId) {
    throw new TypeError("QRIS_STATUS_INPUT_INVALID");
  }
  const {rows}=await queryFn(
    "SELECT o.*,w.status AS w_status FROM qris_deposit_orders o "+
    "JOIN wallet_requests w ON w.id=o.wallet_request_id "+
    "WHERE o.id=$1 AND o.member_id=$2",
    [orderId,session.userId]
  );
  let row=rows[0];
  assert(row,404,"Transaksi QRIS tidak ditemukan.","QRIS_ORDER_NOT_FOUND");
  if(row.status==="WAITING"&&new Date(row.expires_at)<now){
    const expired=await queryFn(
      "UPDATE qris_deposit_orders o SET status='EXPIRED',updated_at=now() "+
      "WHERE o.id=$1 AND o.status='WAITING' "+
      "AND EXISTS (SELECT 1 FROM wallet_requests w WHERE w.id=o.wallet_request_id AND w.status<>'APPROVED') "+
      "RETURNING status,paid_at",
      [orderId]
    );
    if(expired.rowCount>0){
      row={...row,...expired.rows[0]};
    }else{
      // A concurrent webhook may have settled the order after the first read.
      // Re-read both order and wallet state instead of returning a false EXPIRED.
      const latest=await queryFn(
        "SELECT o.*,w.status AS w_status FROM qris_deposit_orders o "+
        "JOIN wallet_requests w ON w.id=o.wallet_request_id "+
        "WHERE o.id=$1 AND o.member_id=$2",
        [orderId,session.userId]
      );
      row=latest.rows[0]||row;
    }
  }
  const credited=row.w_status==="APPROVED";
  return {
    orderId:row.id,
    status:credited?"PAID":row.status,
    settleMode:row.settle_mode,
    amount:Number(row.amount),
    balanceCredited:credited,
    paidAt:row.paid_at||null
  };
}
export async function markLinkedQrisOrderPaid(client,walletRequestId) {
  if(!client||typeof client.query!=="function"||!walletRequestId) {
    throw new TypeError("QRIS_MANUAL_SETTLEMENT_INPUT_INVALID");
  }
  return client.query(
    "UPDATE qris_deposit_orders SET status='PAID',"+ 
    "paid_at=COALESCE(paid_at,now()),settled_at=COALESCE(settled_at,now()),updated_at=now() "+
    "WHERE wallet_request_id=$1 AND status<>'PAID'",
    [walletRequestId]
  );
}
export function parseExactQrisAmount(payload) {
  const raw=payload?.amount?.value??payload?.amount;
  let amount=null;
  if(typeof raw==="number"&&Number.isSafeInteger(raw)) {
    amount=raw;
  } else if(typeof raw==="string") {
    const match=/^(\\d+)(?:\\.0+)?$/.exec(raw.trim());
    if(match) {
      const exact=BigInt(match[1]);
      if(exact<=BigInt(Number.MAX_SAFE_INTEGER)) amount=Number(exact);
    }
  }
  assert(Number.isSafeInteger(amount)&&amount>0,400,"Payload webhook tidak valid.","QRIS_NOTIFY_INVALID");
  return amount;
}

