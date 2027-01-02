import test from "node:test";
import assert from "node:assert/strict";
import { postTransfer, SYSTEM_ACCOUNTS } from "../src/ledger.js";

function insufficientWithdrawalHoldClient() {
  const statements=[];
  return {
    statements,
    async query(sql) {
      const normalized=String(sql).replace(/\\s+/g," ").trim();
      statements.push(normalized);
      if(normalized.startsWith("INSERT INTO ledger_accounts")) return {rows:[],rowCount:0};
      if(normalized.includes("FROM ledger_accounts WHERE owner_user_id=$1")) {
        return {rows:[{id:"member-account",current_balance:"1000"}],rowCount:1};
      }
      if(normalized.includes("FROM ledger_accounts WHERE account_code=$1")) {
        return {rows:[{id:"withdraw-hold",current_balance:"0"}],rowCount:1};
      }
      throw new Error("Unexpected SQL in fail-closed test: "+normalized);
    }
  };
}

test("withdrawal release fails closed when the reserved hold balance is insufficient", async () => {
  const client=insufficientWithdrawalHoldClient();
  await assert.rejects(
    postTransfer(client,{
      memberId:"member-1",systemCode:SYSTEM_ACCOUNTS.WITHDRAW_HOLD,
      memberDelta:1000,type:"WALLET_WITHDRAW_RELEASED",
      referenceType:"WALLET_REQUEST",referenceId:"wallet-1",
      idempotencyKey:"wallet-release:wallet-1"
    }),
    error=>error?.code==="WITHDRAW_HOLD_INSUFFICIENT"
  );
  assert.equal(client.statements.some(sql=>sql.startsWith("INSERT INTO ledger_transactions")),false);
  assert.equal(client.statements.some(sql=>sql.startsWith("UPDATE ledger_accounts")),false);
  assert.equal(client.statements.some(sql=>sql.startsWith("INSERT INTO ledger_entries")),false);
});
