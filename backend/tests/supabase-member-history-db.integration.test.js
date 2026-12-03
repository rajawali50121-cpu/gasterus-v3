import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, tx, closeDatabase } from "../src/db.js";
import { postTransfer, postSystemTransfer } from "../src/ledger.js";

const enabled =
  process.env.SUPABASE_MEMBER_HISTORY_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE);

test("PostgreSQL deferred ledger trigger enqueues member transactions only after commit", {
  skip: !enabled
}, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const memberId = randomUUID();
  const memberAccountId = randomUUID();
  const fundingSystemCode = `SYSTEM:SUPABASE_HISTORY_TEST:${suffix}`;
  const systemFromCode = `SYSTEM:SUPABASE_HISTORY_FROM:${suffix}`;
  const systemToCode = `SYSTEM:SUPABASE_HISTORY_TO:${suffix}`;

  try {
    await pool.query(
      "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
      [memberId, `supabase-history-${suffix}`, "integration-test-only"]
    );
    await pool.query(
      `INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance)
       VALUES($1,$2,$3,'MEMBER',0)`,
      [memberAccountId, memberId, `MEMBER:SUPABASE_HISTORY:${suffix}`]
    );
    await pool.query(
      `INSERT INTO ledger_accounts(id,account_code,account_type,current_balance)
       VALUES($1,$2,'SYSTEM',5000),($3,$4,'SYSTEM',5000)`,
      [randomUUID(), fundingSystemCode, randomUUID(), systemFromCode]
    );
    await pool.query(
      `INSERT INTO ledger_accounts(id,account_code,account_type,current_balance)
       VALUES($1,$2,'SYSTEM',0)`,
      [randomUUID(), systemToCode]
    );

    let memberTransactionId;
    await tx(async client => {
      const posted = await postTransfer(client, {
        memberId,
        systemCode: fundingSystemCode,
        memberDelta: 1000,
        type: "TEST_SUPABASE_MEMBER_HISTORY",
        referenceType: "TEST_SUPABASE_MEMBER_HISTORY",
        referenceId: suffix,
        idempotencyKey: `supabase-history-member:${suffix}`
      });
      memberTransactionId = posted.transactionId;

      const beforeCommit = await client.query(
        `SELECT id FROM supabase_member_history_outbox
         WHERE entity_type='LEDGER_TRANSACTION' AND entity_id=$1`,
        [memberTransactionId]
      );
      assert.equal(beforeCommit.rowCount, 0, "deferred trigger must not enqueue before commit");

      const memberEntry = await client.query(
        `SELECT 1 FROM ledger_entries e
         JOIN ledger_accounts a ON a.id=e.account_id
         WHERE e.transaction_id=$1 AND a.account_type='MEMBER'
           AND a.owner_user_id=$2 AND e.amount_signed=1000`,
        [memberTransactionId, memberId]
      );
      assert.equal(memberEntry.rowCount, 1, "member-owned ledger credit must exist in source transaction");
    });

    const afterCommit = await pool.query(
      `SELECT id,status,attempts
       FROM supabase_member_history_outbox
       WHERE entity_type='LEDGER_TRANSACTION' AND entity_id=$1
         AND source_event_id=$1`,
      [memberTransactionId]
    );
    assert.equal(afterCommit.rowCount, 1, "committed member ledger transaction must enqueue once");
    assert.equal(afterCommit.rows[0].status, "PENDING");
    assert.equal(afterCommit.rows[0].attempts, 0);

    let systemTransactionId;
    await tx(async client => {
      const posted = await postSystemTransfer(client, {
        fromCode: systemFromCode,
        toCode: systemToCode,
        amount: 250,
        type: "TEST_SUPABASE_SYSTEM_ONLY",
        referenceType: "TEST_SUPABASE_SYSTEM_ONLY",
        referenceId: suffix,
        idempotencyKey: `supabase-history-system:${suffix}`
      });
      systemTransactionId = posted.transactionId;
    });

    const systemOutbox = await pool.query(
      `SELECT id FROM supabase_member_history_outbox
       WHERE entity_type='LEDGER_TRANSACTION' AND entity_id=$1`,
      [systemTransactionId]
    );
    assert.equal(systemOutbox.rowCount, 0, "system-only ledger transfers must not enqueue member history");
  } finally {
    // This test uses a disposable CI database; retain ledger and outbox evidence until the job ends.
    await closeDatabase();
  }
});
