import { randomUUID } from "node:crypto";
import { query, tx } from "../db.js";
import { AppError, assert } from "../errors.js";
import { audit } from "../audit.js";
import {
  ensureSystemAccounts,
  postSystemTransfer,
  postTransfer,
  postContraEntries,
  SYSTEM_ACCOUNTS
} from "../ledger.js";
import { evaluateSoccerMarketLeg, evaluateTicketStatus, calculateTicketPayout, __sportsbookSettlementRules } from "./settlement-rules.js";
import { buildSoccerResultSnapshot, hasSettledSoccerResultChanged } from "./result-snapshots.js";
export { buildSoccerResultSnapshot, hasSettledSoccerResultChanged };


function parseProviderPayload(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return {};
}

function validScore(value) {
  return Number.isInteger(value) && value >= 0;
}

async function releaseInternalTicketExposure(client, {
  ticketId, stake, potentialPayout, reason
}) {
  assert(["SETTLEMENT","MANUAL_VOID"].includes(reason),500,
    "Alasan pelepasan exposure internal tidak valid.","SPORTSBOOK_EXPOSURE_RELEASE_REASON_INVALID");
  assert(Number.isSafeInteger(stake)&&stake>0&&Number.isSafeInteger(potentialPayout)&&potentialPayout>=stake,500,
    "Nilai exposure tiket tidak valid.","SPORTSBOOK_EXPOSURE_RELEASE_AMOUNT_INVALID");
  const liability=Math.max(0,potentialPayout-stake);
  const legs=await client.query(`
    SELECT l.id AS ticket_leg_id,l.internal_market_id,l.internal_selection_id,
           s.selection_code
    FROM sportsbook_v2_ticket_legs l
    JOIN sportsbook_internal_selections s
      ON s.id=l.internal_selection_id AND s.market_id=l.internal_market_id
    WHERE l.ticket_id=$1 AND l.pricing_source='gasterus-internal'
    ORDER BY l.internal_market_id,s.selection_code,l.id
    FOR UPDATE OF l,s
  `,[ticketId]);
  let released=0;
  for(const leg of legs.rows){
    const cycleResult=await client.query(`
      SELECT COALESCE(MAX(release_cycle),0)+1 AS release_cycle
      FROM sportsbook_internal_exposure_movements
      WHERE ticket_leg_id=$1
    `,[leg.ticket_leg_id]);
    const releaseCycle=Number(cycleResult.rows[0]?.release_cycle||1);
    const movement=await client.query(`
      INSERT INTO sportsbook_internal_exposure_movements(
        id,ticket_id,ticket_leg_id,market_id,selection_id,
        stake_released,liability_released,reason,release_cycle
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT(ticket_leg_id,release_cycle) DO NOTHING
      RETURNING id
    `,[randomUUID(),ticketId,leg.ticket_leg_id,leg.internal_market_id,
      leg.internal_selection_id,stake,liability,reason,releaseCycle]);
    if(!movement.rowCount)continue;
    const updated=await client.query(`
      UPDATE sportsbook_internal_exposure
      SET stake_total=stake_total-$3,
          gross_liability=gross_liability-$4,
          updated_at=now()
      WHERE market_id=$1 AND selection_id=$2
        AND stake_total >= $3 AND gross_liability >= $4
      RETURNING market_id
    `,[leg.internal_market_id,leg.internal_selection_id,stake,liability]);
    assert(updated.rowCount===1,500,
      "Exposure internal tidak cukup untuk pelepasan; settlement dibatalkan untuk rekonsiliasi.",
      "SPORTSBOOK_EXPOSURE_RELEASE_UNDERFLOW");
    released++;
  }
  return {legs:released,stakeReleased:released*stake,liabilityReleased:released*liability};
}

async function reinstateInternalTicketExposure(client, {
  ticketId, settlementRevisionId, actorId, reason
}) {
  const movements = await client.query(`
    SELECT m.ticket_leg_id,m.market_id,m.selection_id,m.stake_released,m.liability_released
    FROM sportsbook_v2_ticket_legs l
    JOIN LATERAL (
      SELECT movement.ticket_leg_id,movement.market_id,movement.selection_id,
             movement.stake_released,movement.liability_released
      FROM sportsbook_internal_exposure_movements movement
      WHERE movement.ticket_leg_id=l.id AND movement.reason='SETTLEMENT'
      ORDER BY movement.release_cycle DESC
      LIMIT 1
    ) m ON TRUE
    WHERE l.ticket_id=$1 AND l.pricing_source='gasterus-internal'
    ORDER BY l.leg_no
  `,[ticketId]);
  let restored=0;
  for(const movement of movements.rows) {
    const inserted=await client.query(`
      INSERT INTO sportsbook_internal_exposure_reinstatements(
        id,ticket_id,ticket_leg_id,settlement_revision_id,market_id,selection_id,
        stake_restored,liability_restored,actor_id,reason
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(settlement_revision_id,ticket_leg_id) DO NOTHING
      RETURNING id
    `,[randomUUID(),ticketId,movement.ticket_leg_id,settlementRevisionId,
      movement.market_id,movement.selection_id,Number(movement.stake_released),
      Number(movement.liability_released),actorId,reason]);
    if(!inserted.rowCount) continue;
    const updated=await client.query(`
      UPDATE sportsbook_internal_exposure
      SET stake_total=stake_total+$3,
          gross_liability=gross_liability+$4,
          updated_at=now()
      WHERE market_id=$1 AND selection_id=$2
      RETURNING market_id
    `,[movement.market_id,movement.selection_id,
      Number(movement.stake_released),Number(movement.liability_released)]);
    assert(updated.rowCount===1,500,
      "Exposure internal tidak tersedia saat settlement reversal.",
      "SPORTSBOOK_EXPOSURE_REINSTATE_MISSING");
    restored++;
  }
  return {legs:restored};
}

function regularPeriodScore(providerStatus, periodNumber) {
  const periods = Array.isArray(providerStatus?.period_scores)
    ? providerStatus.period_scores
    : [];
  const matches = periods.filter(period =>
    period?.type === "regular_period" && Number(period?.number) === periodNumber
  );
  if (matches.length !== 1) return null;
  const period = matches[0];
  if (!validScore(period.home_score) || !validScore(period.away_score)) return null;
  return { homeScore: period.home_score, awayScore: period.away_score };
}

export function evaluateSportsbookTicketResults(legs, results) {
  if (!Array.isArray(legs) || legs.length === 0 || !Array.isArray(results)) {
    return { ready: false, reason: "TICKET_DATA_INVALID", legStatuses: [] };
  }
  const resultByEvent = new Map(results.map(result => [result.provider_event_id ?? result.providerEventId, result]));
  const legStatuses = [];
  const resultPayloads = [];

  for (const leg of legs) {
    const result = resultByEvent.get(leg.provider_event_id);
    if (!result || result.verified !== true) {
      return { ready: false, reason: "RESULT_NOT_VERIFIED", legStatuses: [] };
    }
    const status = String(result.event_status || "").toLowerCase();
    const providerPayload = parseProviderPayload(result.provider_payload);
    const providerStatus = providerPayload?.sport_event_status ?? {};
    const soccerResult = providerPayload?.soccer_v4;
    if (result.result_source !== "sportradar-soccer-v4") {
      return { ready: false, reason: "RESULT_SOURCE_UNVERIFIED", legStatuses: [] };
    }
    if (soccerResult?.validation_required === true || soccerResult?.decided_by_fed === true ||
        soccerResult?.scout_abandoned === true) {
      return { ready: false, reason: "PROVIDER_RESULT_UNVERIFIED", legStatuses: [] };
    }
    const scorePeriod = soccerResult?.score_period;
    const periodCode = String(leg.period_code ?? "FT").toUpperCase();
    if (!["FT", "HT"].includes(periodCode)) {
      return { ready: false, reason: "SETTLEMENT_PERIOD_UNSUPPORTED", legStatuses: [] };
    }
    if (["abandoned", "postponed"].includes(status)) {
      return {
        ready: false,
        reason: status === "abandoned" ? "PROVIDER_EVENT_ABANDONED" : "PROVIDER_EVENT_POSTPONED",
        legStatuses: [],
        manualReview: true
      };
    }
    const providerConfirmedVoid = status === "cancelled";
    const halftimeScore = regularPeriodScore(providerStatus, 1);
    if (!providerConfirmedVoid && periodCode === "FT" && scorePeriod !== "NORMAL_TIME") {
      return { ready: false, reason: "RESULT_SCORE_PERIOD_UNVERIFIED", legStatuses: [] };
    }
    if (!providerConfirmedVoid && periodCode === "HT" && !halftimeScore) {
      return { ready: false, reason: "HALF_TIME_SCORE_UNAVAILABLE", legStatuses: [] };
    }
    const selectedScore = providerConfirmedVoid ? null : periodCode === "HT"
      ? halftimeScore
      : { homeScore: result.home_score, awayScore: result.away_score };
    const scoreComplete = providerConfirmedVoid || (selectedScore &&
      validScore(selectedScore.homeScore) && validScore(selectedScore.awayScore));
    const isFinal = providerConfirmedVoid || (status === "closed" && scoreComplete);
    if (!isFinal) return { ready: false, reason: "RESULT_NOT_FINAL", legStatuses: [] };

    let resultStatus;
    try {
      resultStatus = evaluateSoccerMarketLeg({
        marketCode: leg.market_code,
        settlementRule: leg.settlement_rule,
        outcomeCode: leg.outcome_code,
        lineValue: leg.line_value,
        result: {
          status, homeScore: selectedScore?.homeScore, awayScore: selectedScore?.awayScore,
          isFinal, verified: result.verified === true
        }
      });
    } catch {
      return { ready: false, reason: "SETTLEMENT_LINE_INVALID", legStatuses: [] };
    }
    if (!resultStatus) {
      return { ready: false, reason: "SETTLEMENT_MAPPING_UNSUPPORTED", legStatuses: [] };
    }
    legStatuses.push({ legId: leg.id, resultStatus });
    resultPayloads.push({
      legId: leg.id,
      providerEventId: leg.provider_event_id,
      resultSource: result.result_source,
      eventStatus: status,
      homeScore: result.home_score,
      awayScore: result.away_score,
      homeNormaltimeScore: validScore(providerStatus.home_normaltime_score) ? providerStatus.home_normaltime_score : null,
      awayNormaltimeScore: validScore(providerStatus.away_normaltime_score) ? providerStatus.away_normaltime_score : null,
      halftimeHomeScore: halftimeScore?.homeScore ?? null,
      halftimeAwayScore: halftimeScore?.awayScore ?? null,
      settlementHomeScore: selectedScore?.homeScore ?? null,
      settlementAwayScore: selectedScore?.awayScore ?? null,
      scorePeriod: scorePeriod ?? null,
      matchStatus: String(providerStatus.match_status ?? "").toLowerCase() || null,
      validationRequired: soccerResult?.validation_required === true,
      decidedByFederation: soccerResult?.decided_by_fed === true,
      scoutAbandoned: soccerResult?.scout_abandoned === true,
      marketCode: leg.market_code,
      settlementRule: leg.settlement_rule,
      outcomeCode: leg.outcome_code,
      lineValue: leg.line_value ?? null,
      periodCode: leg.period_code ?? "FT",
      providerGeneratedAt: result.source_updated_at ?? null,
      receivedAt: result.received_at ?? null,
      verified: true
    });
  }
  return { ready: true, legStatuses, resultPayloads };
}

export function calculateSportsbookSettlementPayout(stake, legs) {
  if (!Number.isSafeInteger(stake) || stake <= 0 || !Array.isArray(legs) || legs.length === 0) {
    throw new AppError(500, "Data payout tiket tidak valid.", "SPORTSBOOK_SETTLEMENT_PAYOUT_INVALID");
  }
  try {
    return calculateTicketPayout(stake, legs);
  } catch (error) {
    throw new AppError(500, "Data hasil atau odds tersimpan tidak valid untuk perhitungan payout.", "SPORTSBOOK_SETTLEMENT_PAYOUT_INVALID", {
      cause: error?.code || error?.message || "UNKNOWN"
    });
  }
}

async function loadResultRevisionIds(client, eventIds) {
  if (!eventIds.length) return [];
  const result = await client.query(`
    SELECT DISTINCT ON (provider_event_id) id
    FROM sportsbook_v2_event_result_revisions
    WHERE provider_event_id = ANY($1::text[])
    ORDER BY provider_event_id, received_at DESC, id DESC
  `, [eventIds]);
  return result.rows.map(row => String(row.id));
}

async function detectSettledResultCorrections(client) {
  const result = await client.query(`
    WITH latest_settlement AS (
      SELECT DISTINCT ON (ticket_id) ticket_id,metadata
      FROM sportsbook_v2_settlement_revisions
      ORDER BY ticket_id,revision_no DESC
    )
    SELECT t.id AS ticket_id,t.reviewed_result_snapshot,ls.metadata,
           l.provider_event_id,l.period_code,
           r.result_source,r.event_status,r.home_score,r.away_score,
           r.received_at,r.verified,r.provider_payload
    FROM sportsbook_v2_tickets t
    JOIN latest_settlement ls ON ls.ticket_id=t.id
    JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
    WHERE t.status <> 'OPEN'
      AND t.settled_at IS NOT NULL
      AND r.received_at > t.settled_at
    FOR UPDATE OF t
  `);

  const changedEventsByTicket = new Map();
  for (const row of result.rows) {
    const metadata = parseProviderPayload(row.metadata);
    const settledRows = Array.isArray(metadata.resultPayloads) ? metadata.resultPayloads : [];
    const settled = settledRows.find(item => item.providerEventId === row.provider_event_id);
    const reviewedRows = Array.isArray(row.reviewed_result_snapshot)
      ? row.reviewed_result_snapshot
      : parseProviderPayload(row.reviewed_result_snapshot);
    const reviewed = Array.isArray(reviewedRows)
      ? reviewedRows.find(item => item.providerEventId === row.provider_event_id)
      : null;
    if (!settled && !reviewed) continue;
    const current = buildSoccerResultSnapshot(row);
    if (hasSettledSoccerResultChanged(reviewed || settled, current)) {
      const eventIds = changedEventsByTicket.get(row.ticket_id) || new Set();
      eventIds.add(row.provider_event_id);
      changedEventsByTicket.set(row.ticket_id,eventIds);
    }
  }

  if (changedEventsByTicket.size) {
    const ticketIds = [...changedEventsByTicket.keys()];
    await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=TRUE,
          review_reason='PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',
          review_detected_at=COALESCE(review_detected_at,now())
      WHERE id = ANY($1::uuid[])
    `, [ticketIds]);
    for (const [ticketId,eventIds] of changedEventsByTicket) {
      for (const eventId of eventIds) {
        await client.query(`
          INSERT INTO sportsbook_v2_result_review_events(
            ticket_id,provider_event_id,review_reason,review_detected_at
          ) VALUES($1,regexp_replace($2,'^sr:match:','sr:sport_event:'),'PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',now())
          ON CONFLICT(ticket_id,provider_event_id) DO UPDATE
          SET review_reason=EXCLUDED.review_reason
        `, [ticketId,eventId]);
      }
    }
  }

  const pending = await client.query(`
    SELECT COUNT(*)::int AS count
    FROM sportsbook_v2_tickets
    WHERE review_required=TRUE
  `);
  return {
    correctionsDetected: changedEventsByTicket.size,
    reviewPending: Number(pending.rows[0]?.count || 0)
  };
}
export async function settleReadySportsbookTickets({ limit = 50, actorId = null } = {}) {
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 250, 400,
    "Batas settlement batch tidak valid.", "SPORTSBOOK_SETTLEMENT_BATCH_INVALID");

  return tx(async client => {
    const candidates = await client.query(`
      SELECT t.id,t.invoice,t.member_id,t.stake,t.status,t.potential_payout
      FROM sportsbook_v2_tickets t
      WHERE t.status = 'OPEN'
        AND t.review_required=FALSE
        AND EXISTS (
          SELECT 1
          FROM sportsbook_v2_ticket_legs candidate_leg
          JOIN sportsbook_v2_event_results candidate_result
            ON candidate_result.provider_event_id = candidate_leg.provider_event_id
          WHERE candidate_leg.ticket_id = t.id
            AND candidate_result.verified = TRUE
            AND candidate_result.event_status IN ('closed','cancelled','abandoned','postponed')
        )
      ORDER BY t.accepted_at ASC
      LIMIT $1
      FOR UPDATE OF t SKIP LOCKED
    `, [limit]);

    const summary = {
      scanned: candidates.rows.length, settled: 0, won: 0, lost: 0, void: 0, push: 0,
      waiting: 0, liquidityBlocked: 0, correctionsDetected: 0,
      reviewPending: 0, manualReview: 0
    };
    const correctionStatus = await detectSettledResultCorrections(client);
    summary.correctionsDetected = correctionStatus.correctionsDetected;
    summary.reviewPending = correctionStatus.reviewPending;

    await ensureSystemAccounts(client);

    // Lock every affected member account first, then all sportsbook settlement
    // system accounts in canonical account_code order. Ticket acceptance uses
    // the same member -> system accounts -> market/selection/exposure order.
    const memberIds=[...new Set(candidates.rows.map(ticket=>String(ticket.member_id)))].sort();
    if(memberIds.length) {
      const memberLocks=await client.query(`
        SELECT owner_user_id
        FROM ledger_accounts
        WHERE owner_user_id=ANY($1::uuid[])
        ORDER BY owner_user_id
        FOR UPDATE
      `,[memberIds]);
      const expectedMembers=new Set(memberIds);
      assert(memberLocks.rowCount===expectedMembers.size,500,
        "Akun saldo member untuk settlement tidak lengkap.","SPORTSBOOK_SETTLEMENT_MEMBER_ACCOUNT_MISSING");
    }
    const requiredLedgerCodes = [
      SYSTEM_ACCOUNTS.CLEARING,
      SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE
    ];
    const systemLocks=await client.query(`
      SELECT account_code
      FROM ledger_accounts
      WHERE account_code=ANY($1::text[])
      ORDER BY account_code
      FOR UPDATE
    `,[requiredLedgerCodes]);
    assert(systemLocks.rowCount===requiredLedgerCodes.length,500,
      "Akun sistem settlement tidak lengkap.","SPORTSBOOK_SETTLEMENT_SYSTEM_ACCOUNT_MISSING");

    for (const ticket of candidates.rows) {
      const legResult = await client.query(`
        SELECT id,provider_event_id,provider_market_key,market_code,outcome_code,
               settlement_rule,line_value,period_code,accepted_odds::text AS accepted_odds,result_status
        FROM sportsbook_v2_ticket_legs
        WHERE ticket_id = $1
        ORDER BY leg_no ASC
        FOR UPDATE
      `, [ticket.id]);
      const legs = legResult.rows;
      if (!legs.length) {
        summary.waiting += 1;
        continue;
      }

      const eventIds = legs.map(leg => leg.provider_event_id);
      const providerResults = await client.query(`
        SELECT provider_event_id,result_source,event_status,home_score,away_score,
               source_updated_at,received_at,verified,provider_payload
        FROM sportsbook_v2_event_results
        WHERE provider_event_id = ANY($1::text[])
        FOR SHARE
      `, [eventIds]);

      const evaluation = evaluateSportsbookTicketResults(legs, providerResults.rows);
      if (!evaluation.ready) {
        summary.waiting += 1;
        if (evaluation.manualReview === true) {
          const reviewReason = evaluation.reason || "PROVIDER_RESULT_REQUIRES_OWNER_REVIEW";
          const flagged = await client.query(`
            UPDATE sportsbook_v2_tickets
            SET review_required=TRUE,
                review_reason=$2,
                review_detected_at=COALESCE(review_detected_at,now())
            WHERE id=$1 AND status='OPEN' AND review_required=FALSE
            RETURNING id
          `, [ticket.id, reviewReason]);
          if (flagged.rowCount) {
            summary.manualReview += 1;
            summary.reviewPending += 1;
          }
          for (const providerResult of providerResults.rows) {
            const eventStatus = String(providerResult.event_status || "").toLowerCase();
            if (!["abandoned","postponed"].includes(eventStatus)) continue;
            await client.query(`
              INSERT INTO sportsbook_v2_result_review_events(
                ticket_id,provider_event_id,review_reason,review_detected_at
              ) VALUES($1,regexp_replace($2,'^sr:match:','sr:sport_event:'),$3,now())
              ON CONFLICT(ticket_id,provider_event_id) DO UPDATE
              SET review_reason=EXCLUDED.review_reason
            `, [ticket.id,providerResult.provider_event_id,
              eventStatus === "abandoned" ? "PROVIDER_EVENT_ABANDONED" : "PROVIDER_EVENT_POSTPONED"]);
          }
        }
        continue;
      }

      const settlementLegs = legs.map(leg => ({
        accepted_odds: leg.accepted_odds,
        resultStatus: evaluation.legStatuses.find(item => item.legId === leg.id)?.resultStatus
      }));
      const stake = Number(ticket.stake);
      const payout = calculateSportsbookSettlementPayout(stake, settlementLegs);
      const ticketStatus = evaluateTicketStatus(
        evaluation.legStatuses.map(item => item.resultStatus), { stake, payout }
      );
      assert(ticketStatus, 500,
        "Status settlement tidak dapat ditentukan dari hasil setiap leg.", "SPORTSBOOK_SETTLEMENT_STATUS_INVALID");
      assert(payout <= Number(ticket.potential_payout), 500,
        "Payout settlement melebihi potensi payout saat diterima.", "SPORTSBOOK_SETTLEMENT_PAYOUT_EXCEEDS_ACCEPTED");

      let ledger = null;
      const ledgerTransactionIds = [];
      const potentialPayout = Number(ticket.potential_payout);
      const profitReserve = potentialPayout - stake;
      assert(profitReserve >= 0, 500, "Cadangan payout tiket tidak valid.", "SPORTSBOOK_RISK_RESERVE_INVALID");

      if (payout > 0) {
        const returned = await postTransfer(client, {
          memberId: ticket.member_id,
          systemCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          memberDelta: payout,
          type: ticketStatus === "VOID" ? "SPORTSBOOK_BET_VOID_REFUND"
            : ticketStatus === "PUSH" ? "SPORTSBOOK_BET_PUSH_RETURN"
              : payout < stake ? "SPORTSBOOK_BET_PARTIAL_LOSS_RETURN"
                : "SPORTSBOOK_BET_PAYOUT",
          referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
          referenceId: ticket.id,
          idempotencyKey: `sportsbook:settlement:${ticket.id}:member-return:v1`,
          metadata: { invoice: ticket.invoice, payout, resultStatus: ticketStatus },
          actorId,
          requireSystemAvailable: true
        });
        assert(returned?.duplicate !== true && returned?.transactionId, 500,
          "Pengembalian payout ke member gagal.", "SPORTSBOOK_SETTLEMENT_MEMBER_RETURN_FAILED");
        ledger = returned;
        ledgerTransactionIds.push(returned.transactionId);
      }

      const lossAmount = Math.max(stake - payout, 0);
      if (lossAmount > 0) {
        const lost = await postSystemTransfer(client, {
          fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          toCode: SYSTEM_ACCOUNTS.CLEARING,
          amount: lossAmount,
          type: payout > 0 ? "SPORTSBOOK_BET_PARTIAL_LOSS" : "SPORTSBOOK_BET_LOST",
          referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
          referenceId: ticket.id,
          idempotencyKey: `sportsbook:settlement:${ticket.id}:loss-remainder:v1`,
          metadata: { invoice: ticket.invoice, payout, lossAmount, resultStatus: ticketStatus },
          actorId,
          requireFromAvailable: true
        });
        assert(lost?.duplicate !== true && lost?.transactionId, 500,
          "Pemindahan bagian stake yang kalah gagal.", "SPORTSBOOK_SETTLEMENT_LOSS_TRANSFER_FAILED");
        ledger ??= lost;
        ledgerTransactionIds.push(lost.transactionId);
      }

      const reserveRelease = potentialPayout - Math.max(stake, payout);
      assert(reserveRelease >= 0, 500,
        "Payout melebihi cadangan tiket.", "SPORTSBOOK_RISK_RESERVE_UNDERFUNDED");
      if (reserveRelease > 0) {
        const released = await postSystemTransfer(client, {
          fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
          amount: reserveRelease,
          type: "SPORTSBOOK_PAYOUT_RESERVE_RELEASE",
          referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
          referenceId: ticket.id,
          idempotencyKey: `sportsbook:settlement:${ticket.id}:reserve-release:v1`,
          metadata: { invoice: ticket.invoice, reason: ticketStatus, released: reserveRelease },
          actorId,
          requireFromAvailable: true
        });
        assert(released?.duplicate !== true && released?.transactionId, 500,
          "Pelepasan risk reserve gagal.", "SPORTSBOOK_RISK_RESERVE_RELEASE_FAILED");
        ledger ??= released;
        ledgerTransactionIds.push(released.transactionId);
      }
      assert(ledger?.duplicate !== true && ledger?.transactionId, 500,
        "Settlement tidak menghasilkan transaksi ledger utama.", "SPORTSBOOK_SETTLEMENT_LEDGER_CONFLICT");

      await releaseInternalTicketExposure(client,{
        ticketId:ticket.id,stake,potentialPayout,reason:"SETTLEMENT"
      });

      for (const item of evaluation.legStatuses) {
        const payload = evaluation.resultPayloads.find(value => value.legId === item.legId);
        await client.query(`
          UPDATE sportsbook_v2_ticket_legs
          SET result_status = $1, result_payload = $2::jsonb
          WHERE id = $3 AND ticket_id = $4 AND result_status = 'PENDING'
        `, [item.resultStatus, JSON.stringify(payload ?? {}), item.legId, ticket.id]);
      }

      const revisionNoResult = await client.query(`
        SELECT COALESCE(MAX(revision_no),0) + 1 AS revision_no
        FROM sportsbook_v2_settlement_revisions
        WHERE ticket_id = $1
      `, [ticket.id]);
      const revisionNo = Number(revisionNoResult.rows[0].revision_no);
      const resultRevisionIds = await loadResultRevisionIds(client, eventIds);
      const revisionId = randomUUID();
      await client.query(`
        INSERT INTO sportsbook_v2_settlement_revisions(
          id,ticket_id,revision_no,previous_status,new_status,payout_amount,
          ledger_transaction_id,result_revision_ids,actor_type,actor_id,reason,metadata
        ) VALUES($1,$2,$3,'OPEN',$4,$5,$6,$7::jsonb,'SYSTEM',$8,$9,$10::jsonb)
      `, [
        revisionId,ticket.id,revisionNo,ticketStatus,payout,ledger.transactionId,
        JSON.stringify(resultRevisionIds),actorId,
        `PROVIDER_CONFIRMED_SOCCER_MARKETS_${ticketStatus}`,
        JSON.stringify({
          invoice: ticket.invoice,
          legs: evaluation.legStatuses,
          resultPayloads: evaluation.resultPayloads,
          ledgerTransactionIds
        })
      ]);

      const updated = await client.query(`
        UPDATE sportsbook_v2_tickets
        SET status = $1, settled_at = now(), settlement_ledger_transaction_id = $2
        WHERE id = $3 AND status = 'OPEN'
        RETURNING id
      `, [ticketStatus,ledger.transactionId,ticket.id]);
      assert(updated.rowCount === 1, 500,
        "Status tiket berubah selama settlement.", "SPORTSBOOK_SETTLEMENT_STATE_CONFLICT");

      await audit({
        actorId, actorRole: "SYSTEM", action: "SPORTSBOOK_TICKET_SETTLED",
        targetType: "SPORTSBOOK_TICKET", targetId: ticket.id,
        details: {
          invoice: ticket.invoice, status: ticketStatus,
          payout, settlementRevisionId: revisionId, ledgerTransactionId: ledger.transactionId,
          ledgerTransactionIds, resultRevisionIds
        },
        client
      });
      summary.settled += 1;
      summary[ticketStatus.toLowerCase()] += 1;
    }
    return summary;
  });
}



export async function listSportsbookResultCorrectionReviews({ limit = 50 } = {}) {
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 200, 400,
    "Batas antrean review tidak valid.", "SPORTSBOOK_REVIEW_LIMIT_INVALID");
  const result = await query(`
    SELECT t.id,t.invoice,t.member_id,t.stake,t.potential_payout,t.status,
           t.review_reason,t.review_detected_at,t.settled_at,
           jsonb_agg(jsonb_build_object(
             'legId',l.id,'providerEventId',l.provider_event_id,
             'periodCode',l.period_code,'marketCode',l.market_code,
             'outcomeCode',l.outcome_code,'acceptedOdds',l.accepted_odds::text,
             'resultStatus',l.result_status,
             'settledResultSnapshot',settled.value,
             'providerStatus',r.event_status,
             'providerHomeScore',r.home_score,'providerAwayScore',r.away_score,
             'providerReceivedAt',r.received_at,'providerVerified',r.verified,
             'matchStatus',r.provider_payload #>> '{sport_event_status,match_status}',
             'normalTimeHomeScore',r.provider_payload #>> '{sport_event_status,home_normaltime_score}',
             'normalTimeAwayScore',r.provider_payload #>> '{sport_event_status,away_normaltime_score}',
             'halfTimePeriods',r.provider_payload #> '{sport_event_status,period_scores}'
           ) ORDER BY l.leg_no) FILTER (WHERE l.id IS NOT NULL) AS legs
    FROM sportsbook_v2_tickets t
    LEFT JOIN LATERAL (
      SELECT metadata
      FROM sportsbook_v2_settlement_revisions sr
      WHERE sr.ticket_id=t.id
      ORDER BY sr.revision_no DESC
      LIMIT 1
    ) settled_revision ON TRUE
    LEFT JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    LEFT JOIN LATERAL jsonb_array_elements(
      COALESCE(settled_revision.metadata->'resultPayloads','[]'::jsonb)
    ) AS settled(value)
      ON settled.value->>'providerEventId'=l.provider_event_id
    LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
    WHERE t.review_required=TRUE
    GROUP BY t.id
    ORDER BY t.review_detected_at ASC NULLS LAST,t.accepted_at ASC
    LIMIT $1
  `, [limit]);
  return { reviews: result.rows, limit };
}

export async function acknowledgeSportsbookResultCorrection({
  ticketId, actorId, note, evidenceReference
}) {
  assert(typeof ticketId === "string" && /^[0-9a-f-]{36}$/i.test(ticketId), 400,
    "ID tiket tidak valid.", "SPORTSBOOK_REVIEW_TICKET_ID_INVALID");
  const cleanNote = String(note || "").trim();
  const cleanEvidence = String(evidenceReference || "").trim();
  assert(cleanNote.length >= 30 && cleanNote.length <= 1000, 400,
    "Catatan review wajib 30–1000 karakter.", "SPORTSBOOK_REVIEW_NOTE_INVALID");
  assert(cleanEvidence.length >= 5 && cleanEvidence.length <= 500, 400,
    "Referensi bukti wajib 5–500 karakter.", "SPORTSBOOK_REVIEW_EVIDENCE_INVALID");

  return tx(async client => {
    const ticketResult = await client.query(`
      SELECT t.id,t.invoice,t.stake,t.status,t.review_required,t.review_reason,
             t.settled_at,t.settlement_ledger_transaction_id,
             latest.new_status AS settlement_status,
             latest.payout_amount AS settlement_payout,
             latest.metadata AS settlement_metadata
      FROM sportsbook_v2_tickets t
      JOIN LATERAL (
        SELECT new_status,payout_amount,metadata
        FROM sportsbook_v2_settlement_revisions
        WHERE ticket_id=t.id
        ORDER BY revision_no DESC
        LIMIT 1
      ) latest ON TRUE
      WHERE t.id=$1
      FOR UPDATE OF t
    `, [ticketId]);
    const ticket = ticketResult.rows[0];
    assert(ticket, 404, "Tiket settlement tidak ditemukan.", "SPORTSBOOK_REVIEW_TICKET_NOT_FOUND");
    assert(ticket.review_required === true && ticket.status !== "OPEN" && ticket.settled_at,
      409, "Tiket tidak berada dalam antrean koreksi hasil settlement.", "SPORTSBOOK_REVIEW_NOT_PENDING");

    const legsResult = await client.query(`
      SELECT l.id,l.provider_event_id,l.provider_market_key,l.market_code,l.outcome_code,
             l.settlement_rule,l.line_value,l.period_code,l.accepted_odds::text AS accepted_odds,
             l.result_status,
             r.result_source,r.event_status,r.home_score,r.away_score,
             r.source_updated_at,r.received_at,r.verified,r.provider_payload
      FROM sportsbook_v2_ticket_legs l
      LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
      WHERE l.ticket_id=$1
      ORDER BY l.leg_no
      FOR UPDATE OF l
    `, [ticketId]);
    assert(legsResult.rowCount > 0 &&
      legsResult.rows.every(row => row.result_source && row.verified === true),
      409, "Hasil provider terverifikasi untuk semua leg belum tersedia.",
      "SPORTSBOOK_REVIEW_RESULT_SNAPSHOT_INCOMPLETE");

    const legs = legsResult.rows;
    const eventIds = [...new Set(legs.map(leg => leg.provider_event_id))];
    const evaluation = evaluateSportsbookTicketResults(legs, legs);
    assert(evaluation.ready, 409,
      "Hasil terbaru belum dapat dinilai secara lengkap; review tetap terbuka.",
      "SPORTSBOOK_REVIEW_RESULT_NOT_SETTLEABLE");

    const settlementLegs = legs.map(leg => ({
      accepted_odds: leg.accepted_odds,
      resultStatus: evaluation.legStatuses.find(item => item.legId === leg.id)?.resultStatus
    }));
    const stake = Number(ticket.stake);
    const payout = calculateSportsbookSettlementPayout(stake, settlementLegs);
    const recalculatedStatus = evaluateTicketStatus(
      evaluation.legStatuses.map(item => item.resultStatus), { stake, payout }
    );
    assert(ticket.status === ticket.settlement_status &&
      recalculatedStatus === ticket.settlement_status &&
      payout === Number(ticket.settlement_payout),
      409, "Koreksi provider mengubah hasil finansial tiket. Rekonsiliasi ledger wajib dilakukan sebelum review ditutup.",
      "SPORTSBOOK_REVIEW_FINANCIAL_RECONCILIATION_REQUIRED");

    const reviewedSnapshot = legs.map(row => buildSoccerResultSnapshot(row));
    const settlementMetadata = parseProviderPayload(ticket.settlement_metadata);
    const revisionNoResult = await client.query(`
      SELECT COALESCE(MAX(revision_no),0)+1 AS revision_no
      FROM sportsbook_v2_settlement_revisions
      WHERE ticket_id=$1
    `, [ticket.id]);
    const revisionNo = Number(revisionNoResult.rows[0].revision_no);
    const resultRevisionIds = await loadResultRevisionIds(client, eventIds);
    const revisionId = randomUUID();
    await client.query(`
      INSERT INTO sportsbook_v2_settlement_revisions(
        id,ticket_id,revision_no,previous_status,new_status,payout_amount,
        ledger_transaction_id,result_revision_ids,actor_type,actor_id,reason,metadata
      ) VALUES($1,$2,$3,$4,$4,$5,$6,$7::jsonb,'OWNER',$8,
        'OWNER_ACKNOWLEDGED_PROVIDER_CORRECTION_NO_FINANCIAL_CHANGE',$9::jsonb)
    `, [
      revisionId,ticket.id,revisionNo,ticket.settlement_status,payout,
      ticket.settlement_ledger_transaction_id,JSON.stringify(resultRevisionIds),actorId,
      JSON.stringify({
        ...settlementMetadata,
        invoice:ticket.invoice,note:cleanNote,evidenceReference:cleanEvidence,
        reviewedResultSnapshot:reviewedSnapshot,financialImpact:"NONE",
        previousSettlementMetadata:settlementMetadata
      })
    ]);

    const updated = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=FALSE,reviewed_at=now(),reviewed_by=$2,review_note=$3,
          reviewed_result_snapshot=$4::jsonb
      WHERE id=$1 AND review_required=TRUE
      RETURNING id,invoice,status,reviewed_at
    `, [ticket.id,actorId,cleanNote,JSON.stringify(reviewedSnapshot)]);
    assert(updated.rowCount === 1, 409,
      "Status antrean review berubah selama proses.", "SPORTSBOOK_REVIEW_STATE_CONFLICT");
    await client.query(
      "DELETE FROM sportsbook_v2_result_review_events WHERE ticket_id=$1",
      [ticket.id]
    );
    await audit({
      actorId,actorRole:"OWNER",action:"SPORTSBOOK_RESULT_CORRECTION_ACKNOWLEDGED",
      targetType:"SPORTSBOOK_TICKET",targetId:ticket.id,
      details:{
        invoice:ticket.invoice,settlementRevisionId:revisionId,resultRevisionIds,
        note:cleanNote,evidenceReference:cleanEvidence,financialImpact:"NONE"
      },
      client
    });
    return { ...updated.rows[0], settlementRevisionId:revisionId, financialImpact:"NONE" };
  });
}


export async function reverseSportsbookSettlement({
  ticketId, actorId, reason, evidenceReference, targetState = "OPEN",
  confirmSettlementReversal
}) {
  assert(typeof ticketId === "string" && /^[0-9a-f-]{36}$/i.test(ticketId), 400,
    "ID tiket tidak valid.", "SPORTSBOOK_REVERSAL_TICKET_ID_INVALID");
  assert(confirmSettlementReversal === true, 400,
    "Owner wajib mengonfirmasi reversal settlement.", "SPORTSBOOK_REVERSAL_CONFIRMATION_REQUIRED");
  assert(["OPEN","VOID"].includes(targetState), 400,
    "Tujuan reversal hanya OPEN atau VOID.", "SPORTSBOOK_REVERSAL_TARGET_INVALID");
  const cleanReason = String(reason || "").trim();
  const cleanEvidence = String(evidenceReference || "").trim();
  assert(cleanReason.length >= 30 && cleanReason.length <= 1000, 400,
    "Alasan reversal wajib 30–1000 karakter.", "SPORTSBOOK_REVERSAL_REASON_INVALID");
  assert(cleanEvidence.length >= 5 && cleanEvidence.length <= 500, 400,
    "Referensi bukti reversal wajib 5–500 karakter.", "SPORTSBOOK_REVERSAL_EVIDENCE_INVALID");

  return tx(async client => {
    const ticketResult = await client.query(`
      SELECT t.id,t.invoice,t.member_id,t.stake,t.potential_payout,t.status,
             t.review_required,t.review_reason,t.settled_at,
             t.settlement_ledger_transaction_id,
             latest.id AS latest_revision_id,latest.revision_no,
             latest.ledger_transaction_id AS latest_ledger_transaction_id,
             latest.metadata AS settlement_metadata
      FROM sportsbook_v2_tickets t
      LEFT JOIN LATERAL (
        SELECT sr.id,sr.revision_no,sr.ledger_transaction_id,sr.metadata
        FROM sportsbook_v2_settlement_revisions sr
        WHERE sr.ticket_id=t.id
          AND sr.new_status=t.status
          AND jsonb_typeof(sr.metadata->'ledgerTransactionIds')='array'
          AND jsonb_array_length(sr.metadata->'ledgerTransactionIds')>0
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(sr.metadata->'ledgerTransactionIds') AS source(transaction_id)
            JOIN ledger_transactions contra
              ON contra.transaction_type='SPORTSBOOK_SETTLEMENT_CONTRA_ENTRY'
             AND contra.metadata->>'reversesTransactionId'=source.transaction_id
          )
        ORDER BY sr.revision_no DESC
        LIMIT 1
      ) latest ON TRUE
      WHERE t.id=$1
      FOR UPDATE OF t
    `,[ticketId]);
    const ticket=ticketResult.rows[0];
    assert(ticket,404,"Tiket settlement tidak ditemukan.","SPORTSBOOK_REVERSAL_TICKET_NOT_FOUND");
    assert(ticket.status!=="OPEN" && ticket.settled_at &&
      ticket.settlement_ledger_transaction_id && ticket.review_required===true,
      409,"Hanya tiket yang sudah settle dan menunggu review koreksi yang dapat dibalik.",
      "SPORTSBOOK_REVERSAL_NOT_ELIGIBLE");

    const settlementMetadata=parseProviderPayload(ticket.settlement_metadata);
    const originalTransactionIds=Array.isArray(settlementMetadata.ledgerTransactionIds)
      ? [...new Set(settlementMetadata.ledgerTransactionIds.map(String))]
      : [];
    assert(originalTransactionIds.length>0 &&
      originalTransactionIds.includes(String(ticket.latest_ledger_transaction_id)),
      409,"Daftar transaksi settlement asal tidak lengkap; reversal ditolak.",
      "SPORTSBOOK_REVERSAL_LEDGER_REFERENCE_MISSING");
    const originals=await client.query(`
      SELECT id FROM ledger_transactions
      WHERE id=ANY($1::uuid[]) AND reference_type='SPORTSBOOK_TICKET_SETTLEMENT'
        AND reference_id=$2
    `,[originalTransactionIds,ticket.id]);
    assert(originals.rowCount===originalTransactionIds.length,409,
      "Transaksi ledger asal tidak cocok dengan tiket.", "SPORTSBOOK_REVERSAL_LEDGER_REFERENCE_MISMATCH");

    const legsResult=await client.query(`
      SELECT id,leg_no,provider_event_id,internal_market_id,internal_selection_id,
             pricing_source,result_status
      FROM sportsbook_v2_ticket_legs
      WHERE ticket_id=$1 ORDER BY leg_no FOR UPDATE
    `,[ticket.id]);
    assert(legsResult.rowCount>0,409,
      "Tiket tidak memiliki leg untuk dipulihkan.", "SPORTSBOOK_REVERSAL_LEGS_MISSING");

    await ensureSystemAccounts(client);
    const revisionNoResult=await client.query(`
      SELECT COALESCE(MAX(revision_no),0)+1 AS revision_no
      FROM sportsbook_v2_settlement_revisions WHERE ticket_id=$1
    `,[ticket.id]);
    const revisionNo=Number(revisionNoResult.rows[0].revision_no);
    const reversalRevisionId=randomUUID();
    const contra=await postContraEntries(client,{
      originalTransactionIds,ticketId:ticket.id,
      settlementRevisionId:reversalRevisionId,actorId,
      reason:cleanReason,evidenceReference:cleanEvidence
    });

    let voidRefund=null;
    let reserveRelease=null;
    if(targetState==="VOID") {
      const stake=Number(ticket.stake);
      const unusedReserve=Number(ticket.potential_payout)-stake;
      assert(Number.isSafeInteger(stake)&&stake>0&&Number.isSafeInteger(unusedReserve)&&unusedReserve>=0,
        500,"Nominal tiket untuk void tidak valid.","SPORTSBOOK_REVERSAL_FINANCIAL_DATA_INVALID");
      voidRefund=await postTransfer(client,{
        memberId:ticket.member_id,systemCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
        memberDelta:stake,type:"SPORTSBOOK_SETTLEMENT_REVERSAL_VOID_REFUND",
        referenceType:"SPORTSBOOK_SETTLEMENT_REVERSAL_VOID",referenceId:ticket.id,
        idempotencyKey:`sportsbook:settlement-reversal-void-refund:${ticket.id}:v1`,
        metadata:{invoice:ticket.invoice,reason:cleanReason,evidenceReference:cleanEvidence},
        actorId,requireSystemAvailable:true
      });
      assert(voidRefund?.duplicate!==true&&voidRefund?.transactionId,409,
        "Refund void terdeteksi duplikat; reversal dibatalkan untuk rekonsiliasi.",
        "SPORTSBOOK_REVERSAL_VOID_REFUND_CONFLICT");
      if(unusedReserve>0) {
        reserveRelease=await postSystemTransfer(client,{
          fromCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          toCode:SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
          amount:unusedReserve,type:"SPORTSBOOK_SETTLEMENT_REVERSAL_RESERVE_RELEASE",
          referenceType:"SPORTSBOOK_SETTLEMENT_REVERSAL_VOID",referenceId:ticket.id,
          idempotencyKey:`sportsbook:settlement-reversal-void-reserve:${ticket.id}:v1`,
          metadata:{invoice:ticket.invoice,reason:"OWNER_SETTLEMENT_REVERSAL_VOID",released:unusedReserve},
          actorId,requireFromAvailable:true
        });
        assert(reserveRelease?.duplicate!==true&&reserveRelease?.transactionId,409,
          "Pelepasan reserve saat void terdeteksi duplikat.",
          "SPORTSBOOK_REVERSAL_RESERVE_CONFLICT");
      }
    }

    const resultRevisionIds=await loadResultRevisionIds(client,
      legsResult.rows.map(row=>row.provider_event_id));
    const contraIds=contra.contraTransactionIds;
    const primaryLedgerId=targetState==="VOID"
      ? voidRefund.transactionId
      : contraIds[0];
    await client.query(`
      INSERT INTO sportsbook_v2_settlement_revisions(
        id,ticket_id,revision_no,previous_status,new_status,payout_amount,
        ledger_transaction_id,result_revision_ids,actor_type,actor_id,reason,metadata
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'OWNER',$9,$10,$11::jsonb)
    `,[
      reversalRevisionId,ticket.id,revisionNo,ticket.status,targetState,
      targetState==="VOID"?Number(ticket.stake):0,primaryLedgerId,
      JSON.stringify(resultRevisionIds),actorId,
      targetState==="VOID"?"OWNER_SETTLEMENT_REVERSED_AND_VOIDED":"OWNER_SETTLEMENT_REVERSED_AND_REOPENED",
      JSON.stringify({
        invoice:ticket.invoice,financialImpact:"CONTRA_ENTRY",
        reversedSettlementRevisionId:ticket.latest_revision_id,
        originalLedgerTransactionIds:originalTransactionIds,
        contraEntryTransactionIds:contraIds,
        voidRefundTransactionId:voidRefund?.transactionId||null,
        reserveReleaseTransactionId:reserveRelease?.transactionId||null,
        reason:cleanReason,evidenceReference:cleanEvidence,targetState
      })
    ]);

    if(targetState==="OPEN") {
      await reinstateInternalTicketExposure(client,{
        ticketId:ticket.id,settlementRevisionId:reversalRevisionId,
        actorId,reason:cleanReason
      });
      await client.query(`
        UPDATE sportsbook_v2_ticket_legs
        SET result_status='PENDING',result_payload='{}'::jsonb
        WHERE ticket_id=$1
      `,[ticket.id]);
    } else {
      await client.query(`
        UPDATE sportsbook_v2_ticket_legs
        SET result_status='VOID',result_payload=$1::jsonb
        WHERE ticket_id=$2
      `,[JSON.stringify({
        status:"VOID",source:"OWNER_SETTLEMENT_REVERSAL",
        reason:cleanReason,evidenceReference:cleanEvidence
      }),ticket.id]);
    }

    const updated=await client.query(`
      UPDATE sportsbook_v2_tickets
      SET status=$2,
          settled_at=CASE WHEN $2='OPEN' THEN NULL ELSE now() END,
          settlement_ledger_transaction_id=CASE WHEN $2='OPEN' THEN NULL ELSE $3::uuid END,
          review_required=FALSE,review_reason=NULL,review_detected_at=NULL,
          reviewed_at=now(),reviewed_by=$4,review_note=$5,
          reviewed_result_snapshot='[]'::jsonb
      WHERE id=$1 AND status=$6 AND review_required=TRUE
      RETURNING id,invoice,status,settled_at,settlement_ledger_transaction_id
    `,[ticket.id,targetState,primaryLedgerId,actorId,cleanReason,ticket.status]);
    assert(updated.rowCount===1,409,
      "Status tiket berubah selama reversal.", "SPORTSBOOK_REVERSAL_STATE_CONFLICT");
    await client.query("DELETE FROM sportsbook_v2_result_review_events WHERE ticket_id=$1",[ticket.id]);
    await audit({
      actorId,actorRole:"OWNER",action:"SPORTSBOOK_SETTLEMENT_REVERSED",
      targetType:"SPORTSBOOK_TICKET",targetId:ticket.id,
      details:{
        invoice:ticket.invoice,previousStatus:ticket.status,targetState,
        reversalRevisionId,originalSettlementRevisionId:ticket.latest_revision_id,
        originalLedgerTransactionIds:originalTransactionIds,
        contraEntryTransactionIds:contraIds,
        voidRefundTransactionId:voidRefund?.transactionId||null,
        reserveReleaseTransactionId:reserveRelease?.transactionId||null,
        reason:cleanReason,evidenceReference:cleanEvidence
      },client
    });
    return {
      ...updated.rows[0],reversalRevisionId,targetState,
      contraEntryTransactionIds:contraIds,
      voidRefundTransactionId:voidRefund?.transactionId||null,
      reserveReleaseTransactionId:reserveRelease?.transactionId||null
    };
  });
}

export async function ownerVoidRefundPostponedSportsbookTicket({
  ticketId, actorId, reason, evidenceReference, confirmFullTicketVoid
}) {
  assert(typeof ticketId === "string" && /^[0-9a-f-]{36}$/i.test(ticketId), 400,
    "ID tiket tidak valid.", "SPORTSBOOK_MANUAL_VOID_TICKET_ID_INVALID");
  assert(confirmFullTicketVoid === true, 400,
    "Owner harus mengonfirmasi pembatalan seluruh tiket dan refund penuh.",
    "SPORTSBOOK_MANUAL_VOID_CONFIRMATION_REQUIRED");
  const cleanReason = String(reason || "").trim();
  const cleanEvidence = String(evidenceReference || "").trim();
  assert(cleanReason.length >= 30 && cleanReason.length <= 1000, 400,
    "Alasan owner wajib 30–1000 karakter.", "SPORTSBOOK_MANUAL_VOID_REASON_INVALID");
  assert(cleanEvidence.length >= 5 && cleanEvidence.length <= 500, 400,
    "Referensi bukti wajib 5–500 karakter.", "SPORTSBOOK_MANUAL_VOID_EVIDENCE_INVALID");

  return tx(async client => {
    const ticketResult = await client.query(`
      SELECT id,invoice,member_id,stake,potential_payout,status,review_required,
             review_reason,settled_at,settlement_ledger_transaction_id,
             EXISTS (
               SELECT 1 FROM sportsbook_v2_settlement_revisions sr
               WHERE sr.ticket_id=sportsbook_v2_tickets.id
             ) AS has_settlement_revision
      FROM sportsbook_v2_tickets
      WHERE id=$1
      FOR UPDATE
    `, [ticketId]);
    const ticket = ticketResult.rows[0];
    assert(ticket, 404, "Tiket tidak ditemukan.", "SPORTSBOOK_MANUAL_VOID_TICKET_NOT_FOUND");
    assert(ticket.status === "OPEN" && ticket.settled_at === null &&
      ticket.settlement_ledger_transaction_id === null && ticket.has_settlement_revision === false, 409,
    "Hanya tiket OPEN yang belum pernah disettle yang dapat di-void/refund.",
    "SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED");
    assert(ticket.review_required === true && [
      "PROVIDER_EVENT_ABANDONED","PROVIDER_EVENT_POSTPONED"
    ].includes(ticket.review_reason), 409,
    "Tiket bukan antrean postponed/abandoned yang memenuhi syarat.",
    "SPORTSBOOK_MANUAL_VOID_NOT_ELIGIBLE");

    const legsResult = await client.query(`
      SELECT l.id,l.leg_no,l.provider_event_id,l.result_status,
             r.result_source,r.event_status,r.home_score,r.away_score,
             r.received_at,r.verified,r.provider_payload
      FROM sportsbook_v2_ticket_legs l
      LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
      WHERE l.ticket_id=$1
      ORDER BY l.leg_no
      FOR UPDATE OF l
    `, [ticketId]);
    assert(legsResult.rowCount > 0 &&
      legsResult.rows.every(row => row.result_status === "PENDING" &&
        row.result_source === "sportradar-soccer-v4" && row.verified === true &&
        ["abandoned","postponed"].includes(String(row.event_status || "").toLowerCase())),
      409, "Seluruh leg harus memiliki hasil provider postponed/abandoned terverifikasi dan masih pending.",
      "SPORTSBOOK_MANUAL_VOID_RESULT_SNAPSHOT_INCOMPLETE");

    const stake = Number(ticket.stake);
    const potentialPayout = Number(ticket.potential_payout);
    const unusedReserve = potentialPayout - stake;
    assert(Number.isSafeInteger(stake) && stake > 0 &&
      Number.isSafeInteger(unusedReserve) && unusedReserve >= 0, 500,
    "Nilai stake atau reserve tiket tidak valid.", "SPORTSBOOK_MANUAL_VOID_FINANCIAL_DATA_INVALID");

    await ensureSystemAccounts(client);
    const refund = await postTransfer(client, {
      memberId:ticket.member_id,systemCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      memberDelta:stake,type:"SPORTSBOOK_BET_MANUAL_VOID_REFUND",
      referenceType:"SPORTSBOOK_TICKET_MANUAL_VOID_REFUND",referenceId:ticket.id,
      idempotencyKey:`sportsbook:manual-void-refund:${ticket.id}:v1`,
      metadata:{
        invoice:ticket.invoice,reason:cleanReason,evidenceReference:cleanEvidence,
        providerReviewReason:ticket.review_reason,refundAmount:stake
      },
      actorId,requireSystemAvailable:true
    });
    assert(refund?.duplicate !== true && refund?.transactionId, 409,
      "Transaksi refund sudah ada; diperlukan rekonsiliasi owner, bukan pengulangan kredit.",
      "SPORTSBOOK_MANUAL_VOID_LEDGER_IDEMPOTENCY_CONFLICT");

    await releaseInternalTicketExposure(client,{
      ticketId:ticket.id,stake,potentialPayout,reason:"MANUAL_VOID"
    });

    let reserveRelease = null;
    if (unusedReserve > 0) {
      reserveRelease = await postSystemTransfer(client, {
        fromCode:SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
        toCode:SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
        amount:unusedReserve,type:"SPORTSBOOK_MANUAL_VOID_RESERVE_RELEASE",
        referenceType:"SPORTSBOOK_TICKET_MANUAL_VOID_REFUND",referenceId:ticket.id,
        idempotencyKey:`sportsbook:manual-void-reserve-release:${ticket.id}:v1`,
        metadata:{invoice:ticket.invoice,reason:"OWNER_MANUAL_VOID",released:unusedReserve},
        actorId,requireFromAvailable:true
      });
      assert(reserveRelease?.duplicate !== true && reserveRelease?.transactionId, 409,
        "Pelepasan reserve terdeteksi duplikat; transaksi dibatalkan untuk rekonsiliasi.",
        "SPORTSBOOK_MANUAL_VOID_RESERVE_IDEMPOTENCY_CONFLICT");
    }

    for (const leg of legsResult.rows) {
      await client.query(`
        UPDATE sportsbook_v2_ticket_legs
        SET result_status='VOID',result_payload=$1::jsonb
        WHERE id=$2 AND ticket_id=$3 AND result_status='PENDING'
      `, [JSON.stringify({
        status:"VOID",source:"OWNER_MANUAL_REVIEW",reason:cleanReason,
        evidenceReference:cleanEvidence,providerEventId:leg.provider_event_id
      }),leg.id,ticket.id]);
    }
    const reviewedSnapshot = legsResult.rows.map(row => buildSoccerResultSnapshot(row));
    const revisionNoResult = await client.query(`
      SELECT COALESCE(MAX(revision_no),0)+1 AS revision_no
      FROM sportsbook_v2_settlement_revisions
      WHERE ticket_id=$1
    `, [ticket.id]);
    const revisionNo = Number(revisionNoResult.rows[0].revision_no);
    const resultRevisionIds = await loadResultRevisionIds(client,
      legsResult.rows.map(row => row.provider_event_id));
    const revisionId = randomUUID();
    const ledgerTransactionIds = [refund.transactionId,reserveRelease?.transactionId].filter(Boolean);
    await client.query(`
      INSERT INTO sportsbook_v2_settlement_revisions(
        id,ticket_id,revision_no,previous_status,new_status,payout_amount,
        ledger_transaction_id,result_revision_ids,actor_type,actor_id,reason,metadata
      ) VALUES($1,$2,$3,'OPEN','VOID',$4,$5,$6::jsonb,'OWNER',$7,
        'OWNER_MANUAL_VOID_POSTPONED_ABANDONED',$8::jsonb)
    `, [
      revisionId,ticket.id,revisionNo,stake,refund.transactionId,
      JSON.stringify(resultRevisionIds),actorId,
      JSON.stringify({
        invoice:ticket.invoice,refundAmount:stake,unusedReserveReleased:unusedReserve,
        ledgerTransactionIds,reason:cleanReason,evidenceReference:cleanEvidence,
        fullTicketVoidConfirmed:true,resultPayloads:reviewedSnapshot
      })
    ]);
    const updated = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET status='VOID',settled_at=now(),settlement_ledger_transaction_id=$2,
          review_required=FALSE,reviewed_at=now(),reviewed_by=$3,review_note=$4,
          reviewed_result_snapshot=$5::jsonb
      WHERE id=$1 AND status='OPEN' AND review_required=TRUE
      RETURNING id,invoice,status,stake,settled_at,settlement_ledger_transaction_id
    `, [ticket.id,refund.transactionId,actorId,cleanReason,JSON.stringify(reviewedSnapshot)]);
    assert(updated.rowCount === 1, 409,
      "Status tiket berubah selama proses void/refund.", "SPORTSBOOK_MANUAL_VOID_STATE_CONFLICT");
    await client.query(
      "DELETE FROM sportsbook_v2_result_review_events WHERE ticket_id=$1",
      [ticket.id]
    );
    await audit({
      actorId,actorRole:"OWNER",action:"SPORTSBOOK_TICKET_MANUALLY_VOIDED_REFUNDED",
      targetType:"SPORTSBOOK_TICKET",targetId:ticket.id,
      details:{
        invoice:ticket.invoice,previousStatus:"OPEN",newStatus:"VOID",
        stakeRefunded:stake,unusedReserveReleased:unusedReserve,
        ledgerTransactionIds,settlementRevisionId:revisionId,
        reason:cleanReason,evidenceReference:cleanEvidence,
        fullTicketVoidConfirmed:true
      },
      client
    });
    return {
      ...updated.rows[0],refundAmount:stake,reserveReleased:unusedReserve,
      ledgerTransactionId:refund.transactionId,settlementRevisionId:revisionId
    };
  });
}

export const __sportsbookSettlement = {
  ...__sportsbookSettlementRules
};
