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
import { evaluateSoccer1x2Leg, evaluateTicketStatus } from "./settlement-rules.js";

const SUPPORTED_MARKET = "SOCCER_1X2_3WAY";
const SUPPORTED_RULE = "SOCCER_1X2_3WAY";
const SCALE = 1_000_000n;
const EXTRA_TIME_MATCH_STATUSES = new Set(["aet", "ap", "overtime", "1st_extra", "2nd_extra",
  "awaiting_penalties", "penalties", "extra_time_halftime"]);

function toOddsMicros(value) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value ?? "").trim());
  if (!match) throw new AppError(500, "Odds tiket tersimpan tidak valid.", "SPORTSBOOK_STORED_ODDS_INVALID");
  const micros = BigInt(match[1]) * SCALE + BigInt((match[2] || "").padEnd(6, "0") || "0");
  assert(micros > SCALE, 500, "Odds tiket tersimpan tidak valid.", "SPORTSBOOK_STORED_ODDS_INVALID");
  return micros;
}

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

function soccerStatusPayload(result) {
  const payload = parseProviderPayload(result?.provider_payload ?? result?.providerPayload);
  return payload?.sport_event_status ?? payload?.sportEventStatus ?? {};
}

export function resolveSoccerSettlementScore(result) {
  const statusPayload = soccerStatusPayload(result);
  const matchStatus = String(statusPayload.match_status ?? "").toLowerCase() || null;
  if (String(result?.event_status ?? "").toLowerCase() === "cancelled") {
    return { ready: true, homeScore: null, awayScore: null, scoreBasis: "CANCELLED", matchStatus };
  }

  const homeNormal = statusPayload.home_normaltime_score;
  const awayNormal = statusPayload.away_normaltime_score;
  if (validScore(homeNormal) && validScore(awayNormal)) {
    return { ready: true, homeScore: homeNormal, awayScore: awayNormal,
      scoreBasis: "NORMAL_TIME", matchStatus };
  }
  if (validScore(homeNormal) !== validScore(awayNormal)) {
    return { ready: false, reason: "REGULATION_SCORE_INCOMPLETE", manualReview: true, matchStatus };
  }
  if (String(result?.event_status ?? "").toLowerCase() === "closed" && !matchStatus) {
    return { ready: false, reason: "MATCH_STATUS_MISSING", manualReview: true, matchStatus };
  }
  if (EXTRA_TIME_MATCH_STATUSES.has(matchStatus)) {
    return { ready: false, reason: "REGULATION_SCORE_UNAVAILABLE", manualReview: true, matchStatus };
  }
  if (validScore(result?.home_score) && validScore(result?.away_score)) {
    return { ready: true, homeScore: result.home_score, awayScore: result.away_score,
      scoreBasis: "TOTAL_SCORE", matchStatus };
  }
  return { ready: false, reason: "RESULT_SCORE_INCOMPLETE", manualReview: true, matchStatus };
}

export function areSettlementResultsFresh(results, now = Date.now(),
  maxAgeSeconds = Number(process.env.SPORTSBOOK_SETTLEMENT_RESULT_MAX_AGE_SECONDS)) {
  if (!Array.isArray(results) || results.length === 0 ||
      !Number.isFinite(now) || !Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0) return false;
  const maxAgeMs = maxAgeSeconds * 1000;
  return results.every(result => {
    const receivedAt = result?.received_at ?? result?.receivedAt;
    const receivedMs = receivedAt instanceof Date
      ? receivedAt.getTime()
      : Date.parse(String(receivedAt ?? ""));
    if (!Number.isFinite(receivedMs)) return false;
    const ageMs = now - receivedMs;
    return ageMs >= 0 && ageMs <= maxAgeMs;
  });
}

export function buildSoccerResultReviewSnapshot(result) {
  const statusPayload = soccerStatusPayload(result);
  return {
    providerEventId: result?.provider_event_id ?? result?.providerEventId ?? null,
    resultSource: result?.result_source ?? result?.resultSource ?? null,
    eventStatus: String(result?.event_status ?? result?.eventStatus ?? "").toLowerCase(),
    homeScore: validScore(result?.home_score) ? result.home_score : null,
    awayScore: validScore(result?.away_score) ? result.away_score : null,
    homeNormaltimeScore: validScore(statusPayload.home_normaltime_score) ? statusPayload.home_normaltime_score : null,
    awayNormaltimeScore: validScore(statusPayload.away_normaltime_score) ? statusPayload.away_normaltime_score : null,
    matchStatus: String(statusPayload.match_status ?? "").toLowerCase() || null,
    verified: result?.verified === true,
    receivedAt: result?.received_at ?? result?.receivedAt ?? null
  };
}

function gradingScores(snapshot) {
  if (validScore(snapshot?.homeNormaltimeScore) && validScore(snapshot?.awayNormaltimeScore)) {
    return [snapshot.homeNormaltimeScore, snapshot.awayNormaltimeScore];
  }
  if (EXTRA_TIME_MATCH_STATUSES.has(String(snapshot?.matchStatus ?? "").toLowerCase())) return [null, null];
  const home = snapshot?.settlementHomeScore ?? snapshot?.homeScore;
  const away = snapshot?.settlementAwayScore ?? snapshot?.awayScore;
  return validScore(home) && validScore(away) ? [home, away] : [null, null];
}

export function hasResultChangedSinceBaseline(settledSnapshot, reviewedSnapshot, currentSnapshot) {
  const baseline = reviewedSnapshot ?? settledSnapshot;
  if (!baseline || !currentSnapshot) return false;
  for (const key of ["resultSource", "eventStatus", "verified"]) {
    if (baseline[key] !== currentSnapshot[key]) return true;
  }
  if (baseline.matchStatus && currentSnapshot.matchStatus &&
      baseline.matchStatus !== currentSnapshot.matchStatus) return true;
  const [baseHome, baseAway] = gradingScores(baseline);
  const [currentHome, currentAway] = gradingScores(currentSnapshot);
  return baseHome !== currentHome || baseAway !== currentAway;
}

export function evaluateSportsbookTicketResults(legs, results) {
  if (!Array.isArray(legs) || legs.length === 0 || !Array.isArray(results)) {
    return { ready: false, reason: "TICKET_DATA_INVALID", legStatuses: [] };
  }
  const resultByEvent = new Map(results.map(result => [result.provider_event_id ?? result.providerEventId, result]));
  const legStatuses = [];
  const resultPayloads = [];

  for (const leg of legs) {
    if (leg.market_code !== SUPPORTED_MARKET || leg.settlement_rule !== SUPPORTED_RULE ||
        !["HOME", "DRAW", "AWAY"].includes(String(leg.outcome_code || "").toUpperCase())) {
      return { ready: false, reason: "SETTLEMENT_MAPPING_UNSUPPORTED", legStatuses: [], manualReview: true };
    }
    const result = resultByEvent.get(leg.provider_event_id);
    if (!result || result.verified !== true) {
      const providerStatus = String(result?.event_status || "").toLowerCase();
      const providerMatchStatus = String(soccerStatusPayload(result)?.match_status ?? "").toLowerCase();
      if (providerStatus === "closed" && !providerMatchStatus) {
        return { ready: false, reason: "MATCH_STATUS_MISSING", legStatuses: [], manualReview: true };
      }
      return { ready: false, reason: "RESULT_NOT_VERIFIED", legStatuses: [] };
    }
    const status = String(result.event_status || "").toLowerCase();
    const score = resolveSoccerSettlementScore(result);
    if (!score.ready) {
      return { ready: false, reason: score.reason, legStatuses: [], manualReview: score.manualReview === true };
    }
    const isFinal = status === "cancelled" || (status === "closed" &&
      (score.scoreBasis === "CANCELLED" ||
        (validScore(score.homeScore) && validScore(score.awayScore))));
    if (!isFinal) {
      return { ready: false, reason: "RESULT_NOT_FINAL", legStatuses: [] };
    }

    const resultStatus = evaluateSoccer1x2Leg({
      marketCode: leg.market_code,
      outcomeCode: leg.outcome_code,
      result: {
        status,
        homeScore: score.homeScore,
        awayScore: score.awayScore,
        isFinal,
        verified: result.verified === true
      }
    });
    if (!resultStatus) {
      return { ready: false, reason: "RESULT_MAPPING_UNRESOLVED", legStatuses: [], manualReview: true };
    }
    const reviewSnapshot = buildSoccerResultReviewSnapshot(result);
    legStatuses.push({ legId: leg.id, resultStatus });
    resultPayloads.push({
      legId: leg.id,
      providerEventId: leg.provider_event_id,
      resultSource: result.result_source,
      eventStatus: status,
      homeScore: result.home_score,
      awayScore: result.away_score,
      homeNormaltimeScore: reviewSnapshot.homeNormaltimeScore,
      awayNormaltimeScore: reviewSnapshot.awayNormaltimeScore,
      settlementHomeScore: score.homeScore,
      settlementAwayScore: score.awayScore,
      scoreBasis: score.scoreBasis,
      matchStatus: score.matchStatus,
      providerGeneratedAt: result.source_updated_at ?? null,
      receivedAt: result.received_at ?? null,
      verified: true
    });
  }

  const ticketStatus = evaluateTicketStatus(legStatuses.map(item => item.resultStatus));
  if (!ticketStatus) return { ready: false, reason: "TICKET_RESULT_INCOMPLETE", legStatuses: [] };
  return { ready: true, ticketStatus, legStatuses, resultPayloads };
}

export function calculateSportsbookSettlementPayout(stake, ticketStatus, legs) {
  if (!Number.isSafeInteger(stake) || stake <= 0 || !Array.isArray(legs) || legs.length === 0) {
    throw new AppError(500, "Data payout tiket tidak valid.", "SPORTSBOOK_SETTLEMENT_PAYOUT_INVALID");
  }
  if (ticketStatus === "LOST") return 0;
  assert(ticketStatus === "WON" || ticketStatus === "VOID", 500,
    "Status settlement tidak dikenal.", "SPORTSBOOK_SETTLEMENT_STATUS_INVALID");
  const winningLegs = legs.filter(leg => leg.resultStatus === "WON");
  if (ticketStatus === "VOID" || winningLegs.length === 0) return stake;
  const micros = winningLegs.map(leg => toOddsMicros(leg.accepted_odds));
  const numerator = micros.reduce((product, value) => product * value, 1n);
  const totalOddsMicros = numerator / (SCALE ** BigInt(micros.length - 1));
  const payout = (BigInt(stake) * totalOddsMicros) / SCALE;
  if (payout > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(500, "Payout melebihi batas numerik.", "SPORTSBOOK_SETTLEMENT_PAYOUT_OVERFLOW");
  }
  return Number(payout);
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
    SELECT t.id AS ticket_id,t.reviewed_result_snapshot,
           ls.metadata,l.provider_event_id,
           r.result_source,r.event_status,r.home_score,r.away_score,
           r.received_at,r.verified,r.provider_payload
    FROM sportsbook_v2_tickets t
    JOIN latest_settlement ls ON ls.ticket_id=t.id
    JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
    WHERE t.status <> 'OPEN'
      AND t.settled_at IS NOT NULL
      AND r.received_at > t.settled_at
  `);

  const changedTicketIds = new Set();
  for (const row of result.rows) {
    const metadata = parseProviderPayload(row.metadata);
    const settled = Array.isArray(metadata.resultPayloads)
      ? metadata.resultPayloads.find(item => item.providerEventId === row.provider_event_id)
      : null;
    if (!settled) continue;
    const reviewedSnapshots = Array.isArray(row.reviewed_result_snapshot)
      ? row.reviewed_result_snapshot
      : parseProviderPayload(row.reviewed_result_snapshot);
    const reviewed = Array.isArray(reviewedSnapshots)
      ? reviewedSnapshots.find(item => item.providerEventId === row.provider_event_id)
      : null;
    const current = buildSoccerResultReviewSnapshot(row);
    if (hasResultChangedSinceBaseline(settled, reviewed, current)) {
      changedTicketIds.add(row.ticket_id);
    }
  }

  if (changedTicketIds.size) {
    await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=TRUE,
          review_reason='PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',
          review_detected_at=CASE WHEN review_required THEN review_detected_at ELSE now() END
      WHERE id = ANY($1::uuid[])
    `, [[...changedTicketIds]]);
  }
  const pending = await client.query(`
    SELECT COUNT(*)::int AS count
    FROM sportsbook_v2_tickets
    WHERE review_required=TRUE
  `);
  return Number(pending.rows[0]?.count || 0);
}

export async function settleReadySportsbookTickets({ limit = 50, actorId = null } = {}) {
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 250, 400,
    "Batas settlement batch tidak valid.", "SPORTSBOOK_SETTLEMENT_BATCH_INVALID");

  return tx(async client => {
    const candidates = await client.query(`
      SELECT t.id,t.invoice,t.member_id,t.stake,t.status,t.potential_payout
      FROM sportsbook_v2_tickets t
      WHERE t.status = 'OPEN'
        AND t.review_required = FALSE
        AND EXISTS (
          SELECT 1
          FROM sportsbook_v2_ticket_legs candidate_leg
          JOIN sportsbook_v2_event_results candidate_result
            ON candidate_result.provider_event_id = candidate_leg.provider_event_id
          WHERE candidate_leg.ticket_id = t.id
            AND candidate_result.verified = TRUE
            AND candidate_result.event_status IN ('closed','cancelled')
        )
      ORDER BY t.accepted_at ASC
      LIMIT $1
      FOR UPDATE OF t SKIP LOCKED
    `, [limit]);

    const summary = {
      scanned: candidates.rows.length, settled: 0, won: 0, lost: 0, void: 0,
      waiting: 0, manualReview: 0, liquidityBlocked: 0, correctionsDetected: 0
    };
    summary.correctionsDetected = await detectSettledResultCorrections(client);

    await ensureSystemAccounts(client);
    for (const ticket of candidates.rows) {
      const legResult = await client.query(`
        SELECT id,provider_event_id,provider_market_key,market_code,outcome_code,
               settlement_rule,accepted_odds::text AS accepted_odds,result_status
        FROM sportsbook_v2_ticket_legs
        WHERE ticket_id = $1
        ORDER BY leg_no ASC
        FOR UPDATE
      `, [ticket.id]);
      const legs = legResult.rows;
      if (!legs.length) {
        summary.manualReview += 1;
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

      const databaseClock = await client.query("SELECT now() AS now");
      const settlementNow = new Date(databaseClock.rows[0].now).getTime();
      if (providerResults.rows.length !== eventIds.length ||
          !areSettlementResultsFresh(providerResults.rows, settlementNow)) {
        summary.waiting += 1;
        continue;
      }

      const evaluation = evaluateSportsbookTicketResults(legs, providerResults.rows);
      if (!evaluation.ready) {
        if (evaluation.manualReview) summary.manualReview += 1;
        else summary.waiting += 1;
        continue;
      }

      const settlementLegs = legs.map(leg => ({
        accepted_odds: leg.accepted_odds,
        resultStatus: evaluation.legStatuses.find(item => item.legId === leg.id)?.resultStatus
      }));
      const payout = calculateSportsbookSettlementPayout(
        Number(ticket.stake), evaluation.ticketStatus, settlementLegs
      );
      assert(payout <= Number(ticket.potential_payout) || evaluation.ticketStatus === "VOID", 500,
        "Payout settlement melebihi potensi payout saat diterima.", "SPORTSBOOK_SETTLEMENT_PAYOUT_EXCEEDS_ACCEPTED");

      let ledger;
      const profitReserve = Number(ticket.potential_payout) - Number(ticket.stake);
      assert(profitReserve >= 0, 500, "Cadangan payout tiket tidak valid.", "SPORTSBOOK_RISK_RESERVE_INVALID");

      if (evaluation.ticketStatus === "LOST") {
        ledger = await postSystemTransfer(client, {
          fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          toCode: SYSTEM_ACCOUNTS.CLEARING,
          amount: Number(ticket.stake),
          type: "SPORTSBOOK_BET_LOST",
          referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
          referenceId: ticket.id,
          idempotencyKey: `sportsbook:settlement:${ticket.id}:lost-stake:v1`,
          metadata: { invoice: ticket.invoice, payout: 0 },
          actorId,
          requireFromAvailable: true
        });
        if (profitReserve > 0) {
          const released = await postSystemTransfer(client, {
            fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
            toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
            amount: profitReserve,
            type: "SPORTSBOOK_PAYOUT_RESERVE_RELEASE",
            referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
            referenceId: ticket.id,
            idempotencyKey: `sportsbook:settlement:${ticket.id}:reserve-release:v1`,
            metadata: { invoice: ticket.invoice, reason: "LOST", released: profitReserve },
            actorId,
            requireFromAvailable: true
          });
          assert(released?.duplicate !== true && released?.transactionId, 500,
            "Pelepasan risk reserve gagal.", "SPORTSBOOK_RISK_RESERVE_RELEASE_FAILED");
        }
      } else {
        ledger = await postTransfer(client, {
          memberId: ticket.member_id,
          systemCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
          memberDelta: payout,
          type: evaluation.ticketStatus === "VOID" ? "SPORTSBOOK_BET_VOID_REFUND" : "SPORTSBOOK_BET_PAYOUT",
          referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
          referenceId: ticket.id,
          idempotencyKey: `sportsbook:settlement:${ticket.id}:payout:v1`,
          metadata: { invoice: ticket.invoice, payout, resultStatus: evaluation.ticketStatus },
          actorId,
          requireSystemAvailable: true
        });
        const unusedReserve = Number(ticket.potential_payout) - payout;
        assert(unusedReserve >= 0, 500,
          "Payout melebihi cadangan tiket.", "SPORTSBOOK_RISK_RESERVE_UNDERFUNDED");
        if (unusedReserve > 0) {
          const released = await postSystemTransfer(client, {
            fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
            toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
            amount: unusedReserve,
            type: "SPORTSBOOK_PAYOUT_RESERVE_RELEASE",
            referenceType: "SPORTSBOOK_TICKET_SETTLEMENT",
            referenceId: ticket.id,
            idempotencyKey: `sportsbook:settlement:${ticket.id}:reserve-release:v1`,
            metadata: { invoice: ticket.invoice, reason: evaluation.ticketStatus, released: unusedReserve },
            actorId,
            requireFromAvailable: true
          });
          assert(released?.duplicate !== true && released?.transactionId, 500,
            "Pelepasan risk reserve gagal.", "SPORTSBOOK_RISK_RESERVE_RELEASE_FAILED");
        }
      }
      assert(ledger?.duplicate !== true && ledger?.transactionId, 500,
        "Settlement menemukan transaksi ledger duplikat yang tidak diharapkan.", "SPORTSBOOK_SETTLEMENT_LEDGER_CONFLICT");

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
        revisionId,ticket.id,revisionNo,evaluation.ticketStatus,payout,ledger.transactionId,
        JSON.stringify(resultRevisionIds),actorId,
        `PROVIDER_CONFIRMED_SOCCER_1X2_${evaluation.ticketStatus}`,
        JSON.stringify({
          invoice: ticket.invoice,
          legs: evaluation.legStatuses,
          resultPayloads: evaluation.resultPayloads
        })
      ]);

      const updated = await client.query(`
        UPDATE sportsbook_v2_tickets
        SET status = $1, settled_at = now(), settlement_ledger_transaction_id = $2
        WHERE id = $3 AND status = 'OPEN'
        RETURNING id
      `, [evaluation.ticketStatus,ledger.transactionId,ticket.id]);
      assert(updated.rowCount === 1, 500,
        "Status tiket berubah selama settlement.", "SPORTSBOOK_SETTLEMENT_STATE_CONFLICT");

      await audit({
        actorId, actorRole: "SYSTEM", action: "SPORTSBOOK_TICKET_SETTLED",
        targetType: "SPORTSBOOK_TICKET", targetId: ticket.id,
        details: {
          invoice: ticket.invoice, status: evaluation.ticketStatus,
          payout, settlementRevisionId: revisionId, ledgerTransactionId: ledger.transactionId,
          resultRevisionIds
        },
        client
      });
      summary.settled += 1;
      summary[evaluation.ticketStatus.toLowerCase()] += 1;
    }
    return summary;
  });
}


export async function ownerVoidRefundPostponedSportsbookTicket({
  ticketId, actorId, reason, evidenceReference, confirmFullTicketVoid
}) {
  assert(typeof ticketId === "string" && /^[0-9a-f-]{36}$/i.test(ticketId), 400,
    "ID tiket tidak valid.", "SPORTSBOOK_MANUAL_VOID_TICKET_ID_INVALID");
  assert(confirmFullTicketVoid === true, 400,
    "Owner harus mengonfirmasi pembatalan seluruh tiket dan refund penuh.", "SPORTSBOOK_MANUAL_VOID_CONFIRMATION_REQUIRED");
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
    "Hanya tiket OPEN yang belum pernah disettle yang dapat di-void/refund.", "SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED");
    assert(ticket.review_required === true && [
      "PROVIDER_EVENT_ABANDONED", "PROVIDER_EVENT_POSTPONED_REPLACED", "PROVIDER_EVENT_POSTPONED"
    ].includes(ticket.review_reason), 409,
    "Tiket bukan antrean postponed/abandoned yang memenuhi syarat.", "SPORTSBOOK_MANUAL_VOID_NOT_ELIGIBLE");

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
      legsResult.rows.every(row => row.result_status === "PENDING"),
    409, "Semua leg harus masih pending sebelum owner membatalkan seluruh tiket.",
    "SPORTSBOOK_MANUAL_VOID_RESULT_SNAPSHOT_INCOMPLETE");

    const eligibleEvents = legsResult.rows.filter(row => {
      if (!row.result_source || !row.received_at) return false;
      const payload = parseProviderPayload(row.provider_payload);
      const replacedBy = payload?.soccer_v4?.replaced_by;
      return row.event_status === "abandoned" || row.event_status === "postponed";
    });
    assert(eligibleEvents.length > 0, 409,
      "Tidak ditemukan event abandoned atau postponed yang tercatat oleh provider.",
      "SPORTSBOOK_MANUAL_VOID_PROVIDER_STATUS_NOT_ELIGIBLE");

    const stake = Number(ticket.stake);
    const potentialPayout = Number(ticket.potential_payout);
    const unusedReserve = potentialPayout - stake;
    assert(Number.isSafeInteger(stake) && stake > 0 &&
      Number.isSafeInteger(unusedReserve) && unusedReserve >= 0, 500,
    "Nilai stake atau reserve tiket tidak valid.", "SPORTSBOOK_MANUAL_VOID_FINANCIAL_DATA_INVALID");

    await ensureSystemAccounts(client);
    const refund = await postTransfer(client, {
      memberId: ticket.member_id,
      systemCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
      memberDelta: stake,
      type: "SPORTSBOOK_BET_MANUAL_VOID_REFUND",
      referenceType: "SPORTSBOOK_TICKET_MANUAL_VOID_REFUND",
      referenceId: ticket.id,
      idempotencyKey: `sportsbook:manual-void-refund:${ticket.id}:v1`,
      metadata: {
        invoice: ticket.invoice, reason: cleanReason, evidenceReference: cleanEvidence,
        providerReviewReason: ticket.review_reason, refundAmount: stake
      },
      actorId,
      requireSystemAvailable: true
    });
    assert(refund?.duplicate !== true && refund?.transactionId, 409,
      "Transaksi refund sudah ada; diperlukan rekonsiliasi owner, bukan pengulangan kredit.",
      "SPORTSBOOK_MANUAL_VOID_LEDGER_IDEMPOTENCY_CONFLICT");

    let reserveRelease = null;
    if (unusedReserve > 0) {
      reserveRelease = await postSystemTransfer(client, {
        fromCode: SYSTEM_ACCOUNTS.SPORTSBOOK_HOLD,
        toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
        amount: unusedReserve,
        type: "SPORTSBOOK_MANUAL_VOID_RESERVE_RELEASE",
        referenceType: "SPORTSBOOK_TICKET_MANUAL_VOID_REFUND",
        referenceId: ticket.id,
        idempotencyKey: `sportsbook:manual-void-reserve-release:${ticket.id}:v1`,
        metadata: { invoice: ticket.invoice, reason: "OWNER_MANUAL_VOID", released: unusedReserve },
        actorId,
        requireFromAvailable: true
      });
      assert(reserveRelease?.duplicate !== true && reserveRelease?.transactionId, 409,
        "Pelepasan reserve terdeteksi duplikat; transaksi dibatalkan untuk rekonsiliasi.",
        "SPORTSBOOK_MANUAL_VOID_RESERVE_IDEMPOTENCY_CONFLICT");
    }

    const ledgerIds = [refund.transactionId, reserveRelease?.transactionId].filter(Boolean);
    const ledgerCheck = await client.query(`
      SELECT t.id,COUNT(e.id)::int AS entry_count,
             COALESCE(SUM(e.amount_signed),0)::bigint AS signed_total,
             BOOL_AND(e.balance_after=e.balance_before+e.amount_signed) AS arithmetic_ok,
             jsonb_agg(jsonb_build_object(
               'accountCode',a.account_code,'ownerUserId',a.owner_user_id,
               'amount',e.amount_signed
             ) ORDER BY a.account_code) AS entries
      FROM ledger_transactions t
      LEFT JOIN ledger_entries e ON e.transaction_id=t.id
      LEFT JOIN ledger_accounts a ON a.id=e.account_id
      WHERE t.id=ANY($1::uuid[])
      GROUP BY t.id
    `, [ledgerIds]);
    assert(ledgerCheck.rowCount === ledgerIds.length &&
      ledgerCheck.rows.every(row => row.entry_count === 2 && Number(row.signed_total) === 0 &&
        row.arithmetic_ok === true), 500,
    "Rekonsiliasi double-entry refund/reserve gagal.", "SPORTSBOOK_MANUAL_VOID_LEDGER_RECONCILIATION_FAILED");

    const accountCheck = await client.query(`
      SELECT a.id,a.current_balance,COALESCE(SUM(e.amount_signed),0)::bigint AS calculated_balance
      FROM ledger_accounts a
      LEFT JOIN ledger_entries e ON e.account_id=a.id
      WHERE a.id IN (
        SELECT DISTINCT e.account_id FROM ledger_entries e WHERE e.transaction_id=ANY($1::uuid[])
      )
      GROUP BY a.id
    `, [ledgerIds]);
    assert(accountCheck.rowCount >= 2 &&
      accountCheck.rows.every(row => Number(row.current_balance) === Number(row.calculated_balance)),
    500, "Saldo akun ledger tidak cocok dengan total entry.", "SPORTSBOOK_MANUAL_VOID_ACCOUNT_RECONCILIATION_FAILED");

    for (const leg of legsResult.rows) {
      await client.query(`
        UPDATE sportsbook_v2_ticket_legs
        SET result_status='VOID',
            result_payload=$1::jsonb
        WHERE id=$2 AND ticket_id=$3 AND result_status='PENDING'
      `, [JSON.stringify({
        status: "VOID", source: "OWNER_MANUAL_REVIEW",
        reason: cleanReason, evidenceReference: cleanEvidence,
        providerEventId: leg.provider_event_id
      }), leg.id, ticket.id]);
    }

    const reviewedSnapshot = legsResult.rows
      .filter(row => row.result_source)
      .map(buildSoccerResultReviewSnapshot);
    const revisionResult = await client.query(`
      SELECT COALESCE(MAX(revision_no),0)+1 AS revision_no
      FROM sportsbook_v2_settlement_revisions
      WHERE ticket_id=$1
    `, [ticket.id]);
    const revisionNo = Number(revisionResult.rows[0].revision_no);
    const resultRevisionIds = await loadResultRevisionIds(client,
      legsResult.rows.map(row => row.provider_event_id));
    const revisionId = randomUUID();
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
        invoice: ticket.invoice, refundAmount: stake, unusedReserveReleased: unusedReserve,
        refundLedgerTransactionId: refund.transactionId,
        reserveReleaseLedgerTransactionId: reserveRelease?.transactionId ?? null,
        reason: cleanReason, evidenceReference: cleanEvidence,
        fullTicketVoidConfirmed: true,
        resultPayloads: reviewedSnapshot,
        eligibleEvents: eligibleEvents.map(row => ({
          providerEventId: row.provider_event_id, eventStatus: row.event_status
        }))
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

    await audit({
      actorId, actorRole: "OWNER", action: "SPORTSBOOK_TICKET_MANUALLY_VOIDED_REFUNDED",
      targetType: "SPORTSBOOK_TICKET", targetId: ticket.id,
      details: {
        invoice: ticket.invoice, previousStatus: "OPEN", newStatus: "VOID",
        stakeRefunded: stake, unusedReserveReleased: unusedReserve,
        refundLedgerTransactionId: refund.transactionId,
        reserveReleaseLedgerTransactionId: reserveRelease?.transactionId ?? null,
        settlementRevisionId: revisionId, reason: cleanReason, evidenceReference: cleanEvidence,
        fullTicketVoidConfirmed: true
      },
      client
    });
    return { ...updated.rows[0], refundAmount: stake, reserveReleased: unusedReserve,
      ledgerTransactionId: refund.transactionId, settlementRevisionId: revisionId };
  });
}

export const __sportsbookSettlement = {
  SUPPORTED_MARKET, SUPPORTED_RULE, SCALE
};


export async function listSportsbookResultCorrectionReviews({ limit = 50 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const result = await query(`
    SELECT t.id,t.invoice,t.status,t.review_reason,t.review_detected_at,
           t.reviewed_at,t.review_note,
           settlement.settled_results,
           COALESCE(jsonb_agg(jsonb_build_object(
             'eventId',l.provider_event_id,
             'home',e.home_name,
             'away',e.away_name,
             'market',l.provider_market_name,
             'selection',l.provider_outcome_name,
             'acceptedOdds',l.accepted_odds::text,
             'currentResult',jsonb_build_object(
               'status',r.event_status,'homeScore',r.home_score,
               'awayScore',r.away_score,
               'homeNormaltimeScore',r.provider_payload #>> '{sport_event_status,home_normaltime_score}',
               'awayNormaltimeScore',r.provider_payload #>> '{sport_event_status,away_normaltime_score}',
               'matchStatus',r.provider_payload #>> '{sport_event_status,match_status}',
               'receivedAt',r.received_at
             )
           ) ORDER BY l.leg_no),'[]'::jsonb) AS legs
    FROM sportsbook_v2_tickets t
    JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    LEFT JOIN sportsbook_v2_events e ON e.provider_event_id=l.provider_event_id
    LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
    LEFT JOIN LATERAL (
      SELECT metadata->'resultPayloads' AS settled_results
      FROM sportsbook_v2_settlement_revisions sr
      WHERE sr.ticket_id=t.id
      ORDER BY sr.revision_no DESC
      LIMIT 1
    ) settlement ON TRUE
    WHERE t.review_required=TRUE
    GROUP BY t.id,settlement.settled_results
    ORDER BY t.review_detected_at ASC
    LIMIT $1
  `, [safeLimit]);
  return { reviews: result.rows, limit: safeLimit };
}

export async function acknowledgeSportsbookResultCorrection({
  ticketId, actorId, note, financiallyReconciled
}) {
  assert(typeof ticketId === "string" && /^[0-9a-f-]{36}$/i.test(ticketId), 400,
    "ID tiket tidak valid.", "SPORTSBOOK_REVIEW_TICKET_ID_INVALID");
  assert(financiallyReconciled === true, 400,
    "Owner harus menyatakan rekonsiliasi finansial sudah dilakukan.", "SPORTSBOOK_REVIEW_FINANCIAL_ATTESTATION_REQUIRED");
  const cleanNote = String(note || "").trim();
  assert(cleanNote.length >= 30 && cleanNote.length <= 1000, 400,
    "Catatan rekonsiliasi wajib 30–1000 karakter.", "SPORTSBOOK_REVIEW_NOTE_INVALID");

  return tx(async client => {
    const current = await client.query(`
      SELECT id,invoice,review_required,review_reason
      FROM sportsbook_v2_tickets
      WHERE id=$1
      FOR UPDATE
    `, [ticketId]);
    assert(current.rows[0], 404, "Tiket tidak ditemukan.", "SPORTSBOOK_REVIEW_TICKET_NOT_FOUND");
    assert(current.rows[0].review_required === true, 409,
      "Tiket tidak sedang berada dalam antrean review.", "SPORTSBOOK_REVIEW_NOT_PENDING");

    const resultRows = await client.query(`
      SELECT l.provider_event_id,r.result_source,r.event_status,r.home_score,r.away_score,
             r.received_at,r.verified,r.provider_payload,
             (SELECT COUNT(*)::int FROM sportsbook_v2_ticket_legs count_leg
              WHERE count_leg.ticket_id=l.ticket_id) AS leg_count
      FROM sportsbook_v2_ticket_legs l
      LEFT JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
      WHERE l.ticket_id=$1
      ORDER BY l.leg_no
      FOR SHARE OF l
    `, [ticketId]);
    assert(resultRows.rowCount > 0 && resultRows.rowCount === Number(resultRows.rows[0]?.leg_count) &&
      resultRows.rows.every(row => row.result_source),
      409, "Hasil terbaru untuk semua leg belum tersedia; review tidak dapat ditutup.",
      "SPORTSBOOK_REVIEW_RESULT_SNAPSHOT_INCOMPLETE");
    const reviewedSnapshot = resultRows.rows.map(buildSoccerResultReviewSnapshot);

    const updated = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=FALSE,reviewed_at=now(),reviewed_by=$2,review_note=$3,
          reviewed_result_snapshot=$4::jsonb
      WHERE id=$1 AND review_required=TRUE
      RETURNING id,invoice,reviewed_at
    `, [ticketId, actorId, cleanNote, JSON.stringify(reviewedSnapshot)]);
    assert(updated.rowCount === 1, 409,
      "Tiket berubah saat review.", "SPORTSBOOK_REVIEW_STATE_CONFLICT");
    await audit({
      actorId, actorRole: "OWNER", action: "SPORTSBOOK_RESULT_CORRECTION_REVIEWED",
      targetType: "SPORTSBOOK_TICKET", targetId: ticketId,
      details: {
        invoice: current.rows[0].invoice,
        previousReason: current.rows[0].review_reason,
        financiallyReconciled: true,
        note: cleanNote
      },
      client
    });
    return updated.rows[0];
  });
}
