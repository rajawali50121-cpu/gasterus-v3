import test from "node:test";
import assert from "node:assert/strict";
import { postSystemTransfer, postTransfer, SYSTEM_ACCOUNTS } from "../src/ledger.js";

function transferClient({ memberBalance, systemBalance, duplicate = false }) {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.startsWith("INSERT INTO ledger_accounts")) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM ledger_accounts WHERE owner_user_id")) {
        return { rows: [{ id: "member-account", current_balance: String(memberBalance) }], rowCount: 1 };
      }
      if (sql.includes("FROM ledger_accounts WHERE account_code")) {
        return { rows: [{ id: "system-account", current_balance: String(systemBalance) }], rowCount: 1 };
      }
      if (sql.startsWith("INSERT INTO ledger_transactions")) {
        return { rows: duplicate ? [] : [{ id: values[0] }], rowCount: duplicate ? 0 : 1 };
      }
      if (sql.startsWith("SELECT id FROM ledger_transactions WHERE")) {
        return { rows: duplicate ? [{ id: "existing-transaction" }] : [], rowCount: duplicate ? 1 : 0 };
      }
      if (sql.startsWith("UPDATE ledger_accounts")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO ledger_entries")) return { rows: [], rowCount: 2 };
      throw new Error("Unexpected SQL in ledger test: " + sql);
    }
  };
}

function systemTransferClient({ fromBalance, toBalance }) {
  const calls = [];
  const balances = new Map([
    ["SYSTEM:FROM", String(fromBalance)],
    ["SYSTEM:TO", String(toBalance)]
  ]);
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.startsWith("INSERT INTO ledger_accounts")) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM ledger_accounts WHERE account_code")) {
        return { rows: [{ id: values[0], current_balance: balances.get(values[0]) }], rowCount: 1 };
      }
      if (sql.startsWith("INSERT INTO ledger_transactions")) return { rows: [{ id: values[0] }], rowCount: 1 };
      if (sql.startsWith("UPDATE ledger_accounts")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO ledger_entries")) return { rows: [], rowCount: 2 };
      throw new Error("Unexpected SQL in system ledger test: " + sql);
    }
  };
}

test("postTransfer performs exact integer arithmetic at the safe-integer boundary", async () => {
  const client = transferClient({
    memberBalance: BigInt(Number.MAX_SAFE_INTEGER) - 1n,
    systemBalance: 100n
  });

  const result = await postTransfer(client, {
    memberId: "member-1",
    systemCode: SYSTEM_ACCOUNTS.BET_HOLD,
    memberDelta: 1,
    type: "LEDGER_PRECISION_TEST",
    referenceType: "TEST",
    referenceId: "safe-boundary"
  });

  assert.equal(result.before, Number.MAX_SAFE_INTEGER - 1);
  assert.equal(result.after, Number.MAX_SAFE_INTEGER);

  const updates = client.calls.filter(call => call.sql.startsWith("UPDATE ledger_accounts"));
  assert.deepEqual(updates.map(call => call.values[0]), [
    String(Number.MAX_SAFE_INTEGER),
    "99"
  ]);

  const entries = client.calls.find(call => call.sql.includes("INSERT INTO ledger_entries"));
  assert.deepEqual(entries.values.slice(3), [
    "1",
    String(Number.MAX_SAFE_INTEGER - 1),
    String(Number.MAX_SAFE_INTEGER),
    entries.values[6],
    "system-account",
    "-1",
    "100",
    "99"
  ]);
});

test("postTransfer fails closed when a PostgreSQL BIGINT balance exceeds the safe integer range", async () => {
  const client = transferClient({
    memberBalance: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    systemBalance: 100n
  });

  await assert.rejects(
    postTransfer(client, {
      memberId: "member-1",
      systemCode: SYSTEM_ACCOUNTS.BET_HOLD,
      memberDelta: -1,
      type: "LEDGER_PRECISION_TEST",
      referenceType: "TEST",
      referenceId: "unsafe-balance"
    }),
    error => error.code === "LEDGER_INTEGER_OUT_OF_RANGE"
  );

  assert.equal(client.calls.some(call => call.sql.startsWith("INSERT INTO ledger_transactions")), false);
  assert.equal(client.calls.some(call => call.sql.startsWith("UPDATE ledger_accounts")), false);
});

test("postSystemTransfer rejects destination balance overflow before writing a transaction", async () => {
  const client = systemTransferClient({
    fromBalance: 100,
    toBalance: BigInt(Number.MAX_SAFE_INTEGER)
  });

  await assert.rejects(
    postSystemTransfer(client, {
      fromCode: "SYSTEM:FROM",
      toCode: "SYSTEM:TO",
      amount: 1,
      type: "LEDGER_PRECISION_TEST",
      referenceType: "TEST",
      referenceId: "system-overflow"
    }),
    error => error.code === "LEDGER_INTEGER_OUT_OF_RANGE"
  );

  assert.equal(client.calls.some(call => call.sql.startsWith("INSERT INTO ledger_transactions")), false);
  assert.equal(client.calls.some(call => call.sql.startsWith("UPDATE ledger_accounts")), false);
});
