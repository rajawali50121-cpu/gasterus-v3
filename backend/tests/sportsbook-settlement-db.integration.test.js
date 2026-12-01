import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  acknowledgeSportsbookResultCorrection,
  ownerVoidRefundPostponedSportsbookTicket,
  settleReadySportsbookTickets
} from "../src/sportsbook-next/settlement-service.js";
import { pool, tx, closeDatabase } from "../src/db.js";
import { persistSoccerResultRevisions } from "../src/sportsbook-next/results-repository.js";

const enabled = process.env.SPORTSBOOK_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE);

test("PostgreSQL executes correction review and ticket settlement transactions", { skip: !enabled }, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const memberId = randomUUID();
  const actorId = null;
  const fixtureTickets = [];
  const eventIds = [];
  const marketKeys = [];
  let eventCounter = 0;
  const assertCode = (code) => error => error?.code === code;

  try {
    await pool.query(
      "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
      [memberId, `sportsbook-db-${suffix}`, "integration-test-only"]
    );
    await pool.query(
      "INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance) VALUES($1,$2,$3,'MEMBER',0)",
      [randomUUID(), memberId, `MEMBER:${suffix}`]
    );
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,'SYSTEM:SPORTSBOOK_HOLD','SYSTEM',0) ON CONFLICT(account_code) DO NOTHING",
      [randomUUID()]
    );
    const hold = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code='SYSTEM:SPORTSBOOK_HOLD'");
    const sourceCode = `SYSTEM:SPORTSBOOK_TEST_SOURCE:${suffix}`;
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,$2,'SYSTEM',0)",
      [randomUUID(), sourceCode]
    );
    const source = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code=$1", [sourceCode]);
    const holdBefore = Number(hold.rows[0].current_balance);
    const sourceBefore = Number(source.rows[0].current_balance);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance+50000 WHERE id=$1", [hold.rows[0].id]);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance-50000 WHERE id=$1", [source.rows[0].id]);
    const seedTransactionId = randomUUID();
    await tx(async client => {
      await client.query(
        "INSERT INTO ledger_transactions(id,transaction_type,reference_type,reference_id,idempotency_key,metadata) VALUES($1,'TEST_SPORTSBOOK_HOLD_SEED','SPORTSBOOK_TEST_SEED',$2,$3,'{}'::jsonb)",
        [seedTransactionId, suffix, `seed:${suffix}`]
      );
      await client.query(
        `INSERT INTO ledger_entries(id,transaction_id,account_id,amount_signed,balance_before,balance_after)
         VALUES($1,$2,$3,-50000,$4,$5),($6,$2,$7,50000,$8,$9)`,
        [randomUUID(), seedTransactionId, source.rows[0].id, sourceBefore, sourceBefore - 50000,
          randomUUID(), hold.rows[0].id, holdBefore, holdBefore + 50000]
      );
    });

    async function addEvent(label, { status = "closed", home = 2, away = 1, matchStatus = "ended" } = {}) {
      const eventId = `sr:sport_event:${Date.now()}${++eventCounter}`;
      const marketKey = `market:${suffix}:${label}`;
      eventIds.push(eventId);
      marketKeys.push(marketKey);
      await pool.query(
        "INSERT INTO sportsbook_v2_events(provider_event_id,sport_id,snapshot_at,event_status) VALUES($1,'sr:sport:1',now(),$2)",
        [eventId, status]
      );
      await pool.query(
        "INSERT INTO sportsbook_v2_markets(provider_event_id,provider_market_key,provider_market_id,snapshot_at) VALUES($1,$2,'sr:market:1',now())",
        [eventId, marketKey]
      );
      return { eventId, marketKey, status, home, away, matchStatus };
    }

    async function addTicket(label, legs, {
      review = false, reviewReason = "TEST_REVIEW", stake = 1000, potential = 2000, status = "OPEN"
    } = {}) {
      const ticketId = randomUUID();
      fixtureTickets.push(ticketId);
      await pool.query(
        `INSERT INTO sportsbook_v2_tickets(
          id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
          balance_before,balance_after,review_required,review_reason
        ) VALUES($1,$2,$3,$4,$5,$6,$10,$7,0,0,$8,$9)`,
        [ticketId, `DB-${suffix}-${label}`, memberId, stake, potential / stake,
          potential, `key-${suffix}-${label}`, review, review ? reviewReason : null, status]
      );
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        await pool.query(
          `INSERT INTO sportsbook_v2_ticket_legs(
            id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
            provider_book_id,provider_selection_key,accepted_odds,source_updated_at,
            market_code,outcome_code,settlement_rule
          ) VALUES($1,$2,$3,$4,$5,'sr:market:1','db-test-book',$6,$7,now(),
                   'SOCCER_1X2_3WAY',$8,'SOCCER_1X2_3WAY')`,
          [randomUUID(), ticketId, i + 1, leg.eventId, leg.marketKey,
            `selection-${label}-${i}`, leg.odds || "2.000000", leg.outcome || "HOME"]
        );
        if (leg.result) {
          await pool.query(
            `INSERT INTO sportsbook_v2_event_results(
              provider_event_id,result_source,event_status,home_score,away_score,
              source_updated_at,received_at,verified,provider_payload
            ) VALUES($1,'sportradar-soccer-v4',$2,$3,$4,now(),now(),TRUE,$5::jsonb)`,
            [leg.eventId, leg.result.status, leg.result.status === "cancelled" ? null : leg.result.home,
              leg.result.status === "cancelled" ? null : leg.result.away,
              JSON.stringify({
                sport_event_status: {
                  status: leg.result.status, match_status: leg.result.matchStatus || null,
                  home_normaltime_score: leg.result.home, away_normaltime_score: leg.result.away
                },
                soccer_v4: {
                  replaced_by: leg.result.replacedBy || null,
                  review_required: leg.result.reviewRequired === true
                }
              })]
          );
        }
      }
      return ticketId;
    }

    // Correction review: successful acknowledgement executes SELECT/UPDATE/INSERT against PostgreSQL.
    const ackEvent = await addEvent("ack");
    const ackTicket = await addTicket("ack", [{
      ...ackEvent, result: { status: "closed", home: 2, away: 1, matchStatus: "ended" }
    }], { review: true, status: "WON" });
    await pool.query("UPDATE sportsbook_v2_tickets SET settled_at=now() WHERE id=$1", [ackTicket]);
    const ack = await acknowledgeSportsbookResultCorrection({
      ticketId: ackTicket, actorId, note: "Verified current provider revision and reconciled ledger for this integration test.",
      financiallyReconciled: true
    });
    assert.equal(ack.id, ackTicket);
    const storedBaseline = await pool.query(
      "SELECT jsonb_array_length(reviewed_result_snapshot)::int AS count,review_required FROM sportsbook_v2_tickets WHERE id=$1",
      [ackTicket]
    );
    assert.equal(storedBaseline.rows[0].count, 1);
    assert.equal(storedBaseline.rows[0].review_required, false);

    const notReviewEvent = await addEvent("not-review");
    const notReviewTicket = await addTicket("not-review", [notReviewEvent], { review: false });
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: notReviewTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_NOT_PENDING")
    );

    const incompleteEvent = await addEvent("incomplete");
    const incompleteTicket = await addTicket("incomplete", [incompleteEvent], { review: true });
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: incompleteTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_RESULT_SNAPSHOT_INCOMPLETE")
    );

    const conflictEvent = await addEvent("conflict");
    await pool.query(
      `INSERT INTO sportsbook_v2_event_results(
        provider_event_id,result_source,event_status,home_score,away_score,
        source_updated_at,received_at,verified,provider_payload
      ) VALUES($1,'sportradar-soccer-v4','closed',2,1,now(),now(),TRUE,'{"sport_event_status":{"match_status":"ended"}}'::jsonb)`,
      [conflictEvent.eventId]
    );
    const conflictTicket = await addTicket("conflict", [conflictEvent], { review: true, status: "WON" });
    await pool.query("UPDATE sportsbook_v2_tickets SET settled_at=now() WHERE id=$1", [conflictTicket]);
    const conflictFunction = `test_suppress_sportsbook_review_update_${suffix}`;
    const conflictTrigger = `test_suppress_sportsbook_review_update_${suffix}`;
    await pool.query(`
      CREATE FUNCTION public.${conflictFunction}() RETURNS trigger
      LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'
    `);
    await pool.query(`
      CREATE TRIGGER ${conflictTrigger}
      BEFORE UPDATE ON sportsbook_v2_tickets
      FOR EACH ROW WHEN (OLD.id = '${conflictTicket}'::uuid)
      EXECUTE FUNCTION public.${conflictFunction}()
    `);
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: conflictTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_STATE_CONFLICT")
    );
    await pool.query(`DROP TRIGGER ${conflictTrigger} ON sportsbook_v2_tickets`);
    await pool.query(`DROP FUNCTION public.${conflictFunction}()`);

    // Owner manual void/refund: abandoned event, full audit + ledger reconciliation + idempotency.
    const abandoned = await addEvent("manual-abandoned", { status: "abandoned", home: null, away: null, matchStatus: null });
    const manualOtherLeg = await addEvent("manual-parlay-other", { status: "scheduled", home: null, away: null, matchStatus: null });
    const manualTicket = await addTicket("manual-abandoned-parlay", [
      { ...abandoned }, { ...manualOtherLeg, odds: "1.500000" }
    ], { review: false });
    await persistSoccerResultRevisions([{
      eventId: abandoned.eventId,
      source: "sportradar-soccer-v4",
      status: "abandoned",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: abandoned.eventId },
        sport_event_status: { status: "abandoned" }
      }
    }]);
    const queuedManual = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [manualTicket]
    );
    assert.equal(queuedManual.rows[0].review_required, true);
    assert.equal(queuedManual.rows[0].review_reason, "PROVIDER_EVENT_ABANDONED");
    const postponed = await addEvent("manual-postponed", { status: "postponed", home: null, away: null, matchStatus: null });
    const postponedTicket = await addTicket("manual-postponed", [postponed], { review: false });
    await persistSoccerResultRevisions([{
      eventId: postponed.eventId,
      source: "sportradar-soccer-v4",
      status: "postponed",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: `sr:sport_event:${Date.now()}${eventCounter + 1000}`,
      payload: {
        sport_event: {
          id: postponed.eventId,
          replaced_by: { id: `sr:sport_event:${Date.now()}${eventCounter + 1000}` }
        },
        sport_event_status: { status: "postponed" }
      }
    }]);
    const queuedPostponed = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [postponedTicket]
    );
    assert.equal(queuedPostponed.rows[0].review_required, true);
    assert.equal(queuedPostponed.rows[0].review_reason, "PROVIDER_EVENT_POSTPONED_REPLACED");
    const postponedRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: postponedTicket, actorId,
      reason: "Provider postponed and replaced this event; owner verified the replacement schedule evidence.",
      evidenceReference: "sportradar-event-review:manual-postponed",
      confirmFullTicketVoid: true
    });
    assert.equal(postponedRefund.status, "VOID");
    assert.equal(Number(postponedRefund.refundAmount), 1000);

    const postponedNoReplacement = await addEvent("manual-postponed-no-replacement", {
      status: "postponed", home: null, away: null, matchStatus: null
    });
    const postponedNoReplacementTicket = await addTicket(
      "manual-postponed-no-replacement", [postponedNoReplacement], { review: false }
    );
    await persistSoccerResultRevisions([{
      eventId: postponedNoReplacement.eventId,
      source: "sportradar-soccer-v4",
      status: "postponed",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: postponedNoReplacement.eventId },
        sport_event_status: { status: "postponed" }
      }
    }]);
    const queuedPostponedNoReplacement = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [postponedNoReplacementTicket]
    );
    assert.equal(queuedPostponedNoReplacement.rows[0].review_required, true);
    assert.equal(queuedPostponedNoReplacement.rows[0].review_reason, "PROVIDER_EVENT_POSTPONED");
    const postponedNoReplacementRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: postponedNoReplacementTicket, actorId,
      reason: "Provider postponed the match without publishing a replacement event; owner verified official status.",
      evidenceReference: "sportradar-event-review:manual-postponed-no-replacement",
      confirmFullTicketVoid: true
    });
    assert.equal(postponedNoReplacementRefund.status, "VOID");
    assert.equal(Number(postponedNoReplacementRefund.refundAmount), 1000);

    const ambiguousClosed = await addEvent("closed-missing-match-status");
    const ambiguousTicket = await addTicket("closed-missing-match-status", [ambiguousClosed], { review: false });
    await persistSoccerResultRevisions([{
      eventId: ambiguousClosed.eventId,
      source: "sportradar-soccer-v4",
      status: "closed",
      homeScore: 2,
      awayScore: 1,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: ambiguousClosed.eventId },
        sport_event_status: { status: "closed", home_score: 2, away_score: 1 }
      }
    }]);
    const queuedAmbiguous = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [ambiguousTicket]
    );
    assert.equal(queuedAmbiguous.rows[0].review_required, true);
    assert.equal(queuedAmbiguous.rows[0].review_reason, "PROVIDER_RESULT_MATCH_STATUS_MISSING");
    // Even if a provider projection later flips verified, owner-review tickets stay out of auto settlement.
    await pool.query("UPDATE sportsbook_v2_event_results SET verified=TRUE WHERE provider_event_id=$1", [ambiguousClosed.eventId]);

    const manualBefore = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    const manualRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: manualTicket, actorId, reason: "Provider marked the event abandoned and owner verified official evidence.",
      evidenceReference: "sportradar-event-review:manual-abandoned",
      confirmFullTicketVoid: true
    });
    assert.equal(manualRefund.status, "VOID");
    const manualLegStates = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1 ORDER BY leg_no",
      [manualTicket]
    );
    assert.deepEqual(manualLegStates.rows.map(row => row.result_status), ["VOID", "VOID"]);
    assert.equal(Number(manualRefund.refundAmount), 1000);
    assert.equal(Number(manualRefund.reserveReleased), 1000);
    const manualAfter = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    assert.equal(Number(manualAfter.rows[0].current_balance) - Number(manualBefore.rows[0].current_balance), 1000);
    const manualLedger = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND reference_id=$1",
      [manualTicket]
    );
    assert.equal(manualLedger.rows[0].count, 2);
    const manualAudit = await pool.query(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE target_type='SPORTSBOOK_TICKET' AND target_id=$1 AND action='SPORTSBOOK_TICKET_MANUALLY_VOIDED_REFUNDED'",
      [manualTicket]
    );
    assert.equal(manualAudit.rows[0].count, 1);
    await assert.rejects(
      ownerVoidRefundPostponedSportsbookTicket({
        ticketId: manualTicket, actorId, reason: "Repeat request should not issue another refund transaction.",
        evidenceReference: "sportradar-event-review:manual-abandoned",
        confirmFullTicketVoid: true
      }),
      assertCode("SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED")
    );
    const manualLedgerAfterDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND reference_id=$1",
      [manualTicket]
    );
    assert.equal(manualLedgerAfterDuplicate.rows[0].count, 2);

    const historicalEvent = await addEvent("manual-historical", { status: "abandoned", home: null, away: null, matchStatus: null });
    const historicalTicket = await addTicket("manual-historical", [{
      ...historicalEvent,
      result: { status: "abandoned", home: null, away: null, reviewRequired: true }
    }], { review: true, reviewReason: "PROVIDER_EVENT_ABANDONED", status: "WON" });
    await assert.rejects(
      ownerVoidRefundPostponedSportsbookTicket({
        ticketId: historicalTicket, actorId, reason: "Historical settled ticket must never be reversed by this path.",
        evidenceReference: "sportradar-event-review:historical",
        confirmFullTicketVoid: true
      }),
      assertCode("SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED")
    );

    // Settlement: real PostgreSQL rows, locks, ledger postings and idempotency.
    const win = await addEvent("win");
    const loss = await addEvent("loss", { home: 0, away: 2 });
    const cancelled = await addEvent("void", { status: "cancelled", home: null, away: null, matchStatus: null });
    const parlayWin = await addEvent("parlay-win");
    const parlayVoid = await addEvent("parlay-void", { status: "cancelled", home: null, away: null, matchStatus: null });

    const winTicket = await addTicket("win", [{ ...win, odds: "2.000000", result: win }]);
    const lossTicket = await addTicket("loss", [{ ...loss, odds: "2.000000", result: loss }]);
    const voidTicket = await addTicket("void", [{
      ...cancelled, odds: "2.000000", result: { ...cancelled, status: "cancelled" }
    }]);
    const parlayTicket = await addTicket("parlay", [
      { ...parlayWin, odds: "2.000000", result: parlayWin },
      { ...parlayVoid, odds: "1.500000", result: { ...parlayVoid, status: "cancelled" } }
    ], { potential: 3000 });

    const previousResultMaxAge = process.env.SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS;
    process.env.SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS = "3600";
    const first = await settleReadySportsbookTickets({ limit: 50, actorId });
    assert.equal(first.settled, 4);
    assert.equal(first.won, 2);
    assert.equal(first.lost, 1);
    assert.equal(first.void, 1);

    const states = await pool.query(
      "SELECT id,status FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[]) ORDER BY invoice",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    assert.deepEqual(new Set(states.rows.map(row => row.status)), new Set(["WON", "LOST", "VOID"]));
    const parlayLegs = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1 ORDER BY leg_no",
      [parlayTicket]
    );
    assert.deepEqual(parlayLegs.rows.map(row => row.result_status), ["WON", "VOID"]);

    const beforeDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    const second = await settleReadySportsbookTickets({ limit: 50, actorId });
    const afterDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    assert.equal(second.settled, 0);
    assert.equal(afterDuplicate.rows[0].count, beforeDuplicate.rows[0].count);
  } finally {
    if (previousResultMaxAge === undefined) delete process.env.SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS;
    else process.env.SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS = previousResultMaxAge;
    // The CI database is disposable. Keep its append-only audit and ledger evidence intact.
    await closeDatabase();
  }
});
