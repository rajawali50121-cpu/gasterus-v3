import test from "node:test";
import assert from "node:assert/strict";
import { getQrisOrderStatus, markLinkedQrisOrderPaid, parseExactQrisAmount } from "../src/qris-order-status.js";

const session={userId:"member-1"};
const orderId="qris-order-1";
const now=new Date("2026-12-21T12:00:00.000Z");
const waiting={
  id:orderId,status:"WAITING",w_status:"PENDING",settle_mode:"AUTO",amount:"50000",
  expires_at:"2026-12-20T12:00:00.000Z",paid_at:null
};

test("QRIS status re-reads wallet and order after a concurrent webhook wins expiry race", async()=>{
  let reads=0;
  const queryFn=async sql=>{
    if(sql.startsWith("SELECT o.*")){
      reads++;
      return {rows:[reads===1?waiting:{...waiting,status:"PAID",w_status:"APPROVED",paid_at:"2026-12-21T11:59:59.000Z"}],rowCount:1};
    }
    if(sql.startsWith("UPDATE qris_deposit_orders"))return {rows:[],rowCount:0};
    throw new Error("Unexpected query: "+sql);
  };
  const result=await getQrisOrderStatus({session,orderId,queryFn,now});
  assert.equal(reads,2);
  assert.equal(result.status,"PAID");
  assert.equal(result.balanceCredited,true);
  assert.equal(result.paidAt,"2026-12-21T11:59:59.000Z");
});

test("QRIS status returns EXPIRED only when its conditional update succeeds", async()=>{
  const queryFn=async sql=>{
    if(sql.startsWith("SELECT o.*"))return {rows:[waiting],rowCount:1};
    if(sql.startsWith("UPDATE qris_deposit_orders"))return {rows:[{status:"EXPIRED",paid_at:null}],rowCount:1};
    throw new Error("Unexpected query: "+sql);
  };
  const result=await getQrisOrderStatus({session,orderId,queryFn,now});
  assert.equal(result.status,"EXPIRED");
  assert.equal(result.balanceCredited,false);
});

test("QRIS status does not mutate an order before its expiry", async()=>{
  let calls=0;
  const queryFn=async()=>{calls++;return {rows:[{...waiting,expires_at:"2026-12-22T12:00:00.000Z"}],rowCount:1};};
  const result=await getQrisOrderStatus({session,orderId,queryFn,now});
  assert.equal(calls,1);
  assert.equal(result.status,"WAITING");
  assert.equal(result.balanceCredited,false);
});


test("manual wallet approval marks its linked QRIS order paid in the same transaction", async()=>{
  let call;
  const client={query:async(sql,params)=>{call={sql:String(sql),params};return {rows:[],rowCount:1};}};
  await markLinkedQrisOrderPaid(client,"wallet-request-1");
  assert.deepEqual(call.params,["wallet-request-1"]);
  assert.match(call.sql,/SET status='PAID'/);
  assert.match(call.sql,/paid_at=COALESCE\(paid_at,now\(\)\)/);
  assert.match(call.sql,/settled_at=COALESCE\(settled_at,now\(\)\)/);
  assert.match(call.sql,/WHERE wallet_request_id=\$1 AND status<>'PAID'/);
  assert.doesNotMatch(call.sql,/raw_notify/);
});


test("QRIS webhook accepts exact IDR integers and rejects rounded fractional amounts",()=>{
  assert.equal(parseExactQrisAmount({amount:{value:"50000.00"}}),50000);
  assert.equal(parseExactQrisAmount({amount:"50000"}),50000);
  assert.throws(()=>parseExactQrisAmount({amount:{value:"50000.4"}}),{
    code:"QRIS_NOTIFY_INVALID"
  });
  assert.throws(()=>parseExactQrisAmount({amount:{value:"0"}}),{
    code:"QRIS_NOTIFY_INVALID"
  });
  assert.throws(()=>parseExactQrisAmount({amount:"1e3"}),{
    code:"QRIS_NOTIFY_INVALID"
  });
  assert.throws(()=>parseExactQrisAmount({amount:"0x10"}),{
    code:"QRIS_NOTIFY_INVALID"
  });
  assert.throws(()=>parseExactQrisAmount({amount:"9007199254740992"}),{
    code:"QRIS_NOTIFY_INVALID"
  });
});


test("an already-approved wallet request prevents a stale WAITING QRIS order from expiring",async()=>{
  let reads=0,updates=0;
  const credited={...waiting,status:"WAITING",w_status:"APPROVED",paid_at:null};
  const queryFn=async sql=>{
    if(sql.startsWith("SELECT o.*")){
      reads++;
      return {rows:[credited],rowCount:1};
    }
    if(sql.startsWith("UPDATE qris_deposit_orders")){
      updates++;
      assert.match(sql,/w\.status<>'APPROVED'/);
      return {rows:[],rowCount:0};
    }
    throw new Error("Unexpected query: "+sql);
  };
  const result=await getQrisOrderStatus({session,orderId,queryFn,now});
  assert.equal(updates,1);
  assert.equal(reads,2);
  assert.equal(result.status,"PAID");
  assert.equal(result.balanceCredited,true);
});
