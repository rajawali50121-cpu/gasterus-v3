import { randomUUID } from "node:crypto";
import { query, tx } from "../db.js";
import { AppError, assert } from "../errors.js";
import { audit } from "../audit.js";
import {
  ensureSystemAccounts,
  postSystemTransfer,
  postTransfer,
  SYSTEM_ACCOUNTS
} from "../ledger.js";
import { evaluateSoccerMarketLeg, evaluateTicketStatus, calculateTicketPayout, __sportsbookSettlementRules } from "./settlement-rules.js";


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

export function buildSoccerResultSnapshot(result) {
  const payload = parseProviderPayload(result?.provider_payload ?? result?.providerPayload);
  const status = payload?.sport_event_status ?? {};
  const soccer = payload?.soccer_v4 ?? {};
  const periodCode = String(result?.period_code ?? result?.periodCode ?? "FT").toUpperCase();
  const halftimeScore = regularPeriodScore(status, 1);
  const settlementScore = periodCode === "HT"
    ? halftimeScore
    : {
        homeScore: validScore(result?.home_score) ? result.home_score : null,
        awayScore: validScore(result?.away_score) ? result.away_score : null
      };
  return {
    providerEventId: result?.provider_event_id ?? result?.providerEventId ?? null,
    resultSource: result?.result_source ?? result?.resultSource ?? null,
    eventStatus: String(result?.event_status ?? result?.eventStatus ?? "").toLowerCase(),
    periodCode,
    homeScore: settlementScore?.homeScore ?? null,
    awayScore: settlementScore?.awayScore ?? null,
    settlementHomeScore: settlementScore?.homeScore ?? null,
    settlementAwayScore: settlementScore?.awayScore ?? null,
    homeNormaltimeScore: periodCode === "FT" && validScore(status.home_normaltime_score) ? status.home_normaltime_score : null,
    awayNormaltimeScore: periodCode === "FT" && validScore(status.away_normaltime_score) ? status.away_normaltime_score : null,
    halftimeHomeScore: periodCode === "HT" ? halftimeScore?.homeScore ?? null : null,
    halftimeAwayScore: periodCode === "HT" ? halftimeScore?.awayScore ?? null : null,
    scorePeriod: periodCode === "FT" ? soccer.score_period ?? null : null,
    matchStatus: String(status.match_status ?? "").toLowerCase() || null,
    verified: result?.verified === true,
    validationRequired: soccer.validation_required === true,
    decidedByFederation: soccer.decided_by_fed === true,
    scoutAbandoned: soccer.scout_abandoned === true,
    receivedAt: result?.received_at ?? result?.receivedAt ?? null
  };
}

function comparableResultSnapshot(value) {
  const periodCode = String(value?.periodCode ?? value?.period_code ?? "FT").toUpperCase();
  const homeScore = periodCode === "HT"
    ? validScore(value?.settlementHomeScore) ? value.settlementHomeScore
      : validScore(value?.halftimeHomeScore) ? value.halftimeHomeScore : null
    : validScore(value?.homeScore) ? value.homeScore : null;
  const awayScore = periodCode === "HT"
    ? validScore(value?.settlementAwayScore) ? value.settlementAwayScore
      : validScore(value?.halftimeAwayScore) ? value.halftimeAwayScore : null
    : validScore(value?.awayScore) ? value.awayScore : null;
  return {
    resultSource: value?.resultSource ?? value?.result_source ?? null,
    eventStatus: String(value?.eventStatus ?? value?.event_status ?? "").toLowerCase(),
    periodCode,
    homeScore,
    awayScore,
    homeNormaltimeScore: periodCode === "FT" && validScore(value?.homeNormaltimeScore) ? value.homeNormaltimeScore : null,
    awayNormaltimeScore: periodCode === "FT" && validScore(value?.awayNormaltimeScore) ? value.awayNormaltimeScore : null,
    halftimeHomeScore: periodCode === "HT" && validScore(value?.halftimeHomeScore) ? value.halftimeHomeScore : null,
    halftimeAwayScore: periodCode === "HT" && validScore(value?.halftimeAwayScore) ? value.halftimeAwayScore : null,
    scorePeriod: periodCode === "FT" ? value?.scorePeriod ?? null : null,
    matchStatus: String(value?.matchStatus ?? "").toLowerCase() || null,
    verified: value?.verified === true,
    validationRequired: value?.validationRequired === true,
    decidedByFederation: value?.decidedByFederation === true,
    scoutAbandoned: value?.scoutAbandoned === true
  };
}

export function hasSettledSoccerResultChanged(settledSnapshot, currentSnapshot) {
  if (!settledSnapshot || !currentSnapshot) return false;
  const before = comparableResultSnapshot(settledSnapshot);
  const current = comparableResultSnapshot(currentSnapshot);
  return Object.keys(before).some(key => before[key] !== current[key]);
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
        reason: "PROVIDER_EVENT_REQUIRES_OWNER_REVIEW",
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

  const changedTicketIds = new Set();
  for (const row of result.rows) {
    const metadata = parseProviderPayload(row.metadata);
    const settledRows = Array.isArray(metadata.resultPayloads) ? metadata.resultPayloads : [];
    const settled = settledRows.find(item => item.providerEventId === row.provider_event_id);
    if (!settled) continue;
    const reviewedRows = Array.isArray(row.reviewed_result_snapshot)
      ? row.reviewed_result_snapshot
      : parseProviderPayload(row.reviewed_result_snapshot);
    const reviewed = Array.isArray(reviewedRows)
      ? reviewedRows.find(item => item.providerEventId === row.provider_event_id)
      : null;
    const current = buildSoccerResultSnapshot(row);
    if (hasSettledSoccerResultChanged(reviewed || settled, current)) {
      changedTicketIds.add(row.ticket_id);
    }
  }

  if (changedTicketIds.size) {
    await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=TRUE,
          review_reason='PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',
          review_detected_at=COALESCE(review_detected_at,now())
      WHERE id = ANY($1::uuid[])
    `, [[...changedTicketIds]]);
  }

  const pending = await client.query(`
    SELECT COUNT(*)::int AS count
    FROM sportsbook_v2_tickets
    WHERE review_required=TRUE
  `);
  return {
    correctionsDetected: changedTicketIds.size,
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


export const __sportsbookSettlement = {
  ...__sportsbookSettlementRules
};
