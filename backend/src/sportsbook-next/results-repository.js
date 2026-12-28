import { normalizeSportEventId } from "./results.js";
import { buildSoccerResultSnapshot, hasSettledSoccerResultChanged } from "./result-snapshots.js";

function validDate(value) {
  const time = value instanceof Date
    ? value.getTime()
    : typeof value === "number"
      ? value
      : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function parsePayload(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return {};
}

function providerEventIdFrom(event) {
  const payload = parsePayload(event.providerPayload ?? event.provider_payload ?? event.payload);
  return normalizeSportEventId(payload?.sport_event?.id) ??
    normalizeSportEventId(event.providerEventId ?? event.provider_event_id);
}


export function buildSoccerResultCandidateGroups(events, {
  now = Date.now(), bufferMinutes = 150, maxLookbackDays = 7
} = {}) {
  const nowMs = validDate(now);
  if (nowMs === null || !Number.isFinite(bufferMinutes) || bufferMinutes < 0 ||
      !Number.isInteger(maxLookbackDays) || maxLookbackDays < 1) {
    throw new TypeError("SOCCER_V4_RESULT_CANDIDATE_CONFIG_INVALID");
  }
  const cutoff = nowMs - bufferMinutes * 60_000;
  const groups = new Map();
  const recheckGroups = new Set();
  const uniqueEvents = new Map();
  let candidateCount = 0;
  let correctionWatchCount = 0;

  for (const event of Array.isArray(events) ? events : []) {
    const hasOpenTicket = event.hasOpenTicket ?? event.has_open_ticket ?? true;
    const correctionWatch = event.correctionWatch === true || event.correction_watch === true;
    const modelTraining = event.modelTraining === true || event.model_training === true;
    if (hasOpenTicket !== true && !correctionWatch && !modelTraining) continue;
    const eventId = providerEventIdFrom(event);
    if (!eventId) continue;
    const existing = uniqueEvents.get(eventId);
    const rank = value => {
      const state = String(value.resultStatus ?? value.result_status ?? value.event_status ?? "").toLowerCase();
      const verified = (value.resultVerified ?? value.result_verified ?? value.verified) === true;
      if (["cancelled", "abandoned", "postponed"].includes(state) && verified) return 4;
      if (state === "closed" && verified) return 3;
      if (["abandoned", "postponed"].includes(state)) return 2;
      return 1;
    };
    if (!existing || rank(event) > rank(existing)) uniqueEvents.set(eventId, { ...event, providerEventId: eventId });
  }

  for (const event of uniqueEvents.values()) {
    const correctionWatch = event.correctionWatch === true || event.correction_watch === true;
    const kickoff = validDate(event.scheduledAt ?? event.scheduled_at);
    if (kickoff === null || kickoff > cutoff) continue;
    const status = String(event.resultStatus ?? event.result_status ?? event.event_status ?? "").toLowerCase();
    const verified = (event.resultVerified ?? event.result_verified ?? event.verified) === true;
    const isVerifiedFinal = (["cancelled", "abandoned", "postponed"].includes(status) && verified) ||
      (status === "closed" && verified);
    const date = new Date(kickoff).toISOString().slice(0, 10);
    const hasOpenTicket = event.hasOpenTicket ?? event.has_open_ticket ?? true;
    if (hasOpenTicket === true || correctionWatch) recheckGroups.add(date);

    if (correctionWatch) {
      groups.set(date, (groups.get(date) || 0) + 1);
      correctionWatchCount += 1;
      continue;
    }
    if (isVerifiedFinal) continue;

    // Keep every unresolved ticket in automatic result polling, even beyond the ordinary lookback.
    // The worker's provider quota guard remains authoritative for every request.
    groups.set(date, (groups.get(date) || 0) + 1);
    candidateCount += 1;
  }

  return {
    dates: [...groups.keys()].sort(),
    recheckDates: [...recheckGroups].sort(),
    candidateCount,
    correctionWatchCount
  };
}

export function selectOldestDueSoccerResultDate(dates, lastPolls = {}, now = Date.now(), intervalMs = 60 * 60 * 1000, cursors = {}, intervalForDate = null, priorityDate = null, recheckDates = []) {
  if (!Array.isArray(dates) || !lastPolls || typeof lastPolls !== "object" ||
      !Number.isFinite(now) || !Number.isFinite(intervalMs) || intervalMs < 0 || !Array.isArray(recheckDates)) throw new TypeError("SOCCER_V4_RESULT_DATE_SELECTION_INVALID");
  const recheck = new Set(recheckDates);
  return [...new Set(dates)].map(date => {
    const cursor = Number(cursors[date] || 0), lastPoll = Number(lastPolls[date] || 0);
    const dueInterval = typeof intervalForDate === "function" ? intervalForDate(date) : intervalMs;
    const due = cursor > 0 || (recheck.has(date) && Number.isFinite(dueInterval) && dueInterval >= 0 &&
      (!Number.isFinite(lastPoll) || lastPoll <= 0 || now - lastPoll >= dueInterval));
    return { date, due, priority: date === priorityDate ? 0 : cursor > 0 ? 1 : 2 };
  }).filter(item => item.due).sort((a,b) => a.priority-b.priority || a.date.localeCompare(b.date))[0]?.date ?? null;
}

export async function listResultCandidateDates({
  bufferMinutes = Number(process.env.SOCCER_V4_RESULT_BUFFER_MINUTES ?? 150),
  maxLookbackDays = Number(process.env.SOCCER_V4_MAX_LOOKBACK_DAYS ?? 7),
  correctionWatchDays = Number(process.env.SPORTRADAR_SOCCER_CORRECTION_WATCH_DAYS ?? 7),
  now = new Date()
} = {}) {
  if (!Number.isFinite(bufferMinutes) || bufferMinutes < 0 ||
      !Number.isInteger(maxLookbackDays) || maxLookbackDays < 1 ||
      !Number.isInteger(correctionWatchDays) || correctionWatchDays < 1 || correctionWatchDays > 30) {
    throw new TypeError("SOCCER_V4_RESULT_CANDIDATE_CONFIG_INVALID");
  }
  const { tx } = await import("./db.js");
  return tx(async client => {
    const result = await client.query(`
      SELECT e.provider_event_id, e.scheduled_at,
             r.event_status AS result_status,
             r.verified AS result_verified,
             r.source_updated_at AS provider_generated_at,
             r.received_at,
             r.provider_payload,
             COALESCE(BOOL_OR(t.status='OPEN'),FALSE) AS has_open_ticket,
             COALESCE(BOOL_OR(t.status <> 'OPEN' AND t.settled_at >= $4::timestamptz - ($3::text || ' days')::interval),FALSE) AS correction_watch,
             COALESCE(BOOL_OR(t.id IS NULL AND lower(e.event_status)='closed'),FALSE) AS model_training
      FROM sportsbook_v2_events e
      LEFT JOIN sportsbook_v2_ticket_legs l
        ON regexp_replace(l.provider_event_id, '^sr:match:', 'sr:sport_event:') =
           regexp_replace(e.provider_event_id, '^sr:match:', 'sr:sport_event:')
      LEFT JOIN sportsbook_v2_tickets t ON t.id=l.ticket_id
      LEFT JOIN sportsbook_v2_event_results r
        ON regexp_replace(e.provider_event_id, '^sr:match:', 'sr:sport_event:') =
           regexp_replace(r.provider_event_id, '^sr:match:', 'sr:sport_event:')
      WHERE e.scheduled_at IS NOT NULL
        AND e.scheduled_at <= $1::timestamptz - ($2::text || ' minutes')::interval
        AND (
          t.status='OPEN'
          OR (t.status <> 'OPEN' AND t.settled_at IS NOT NULL
              AND t.settled_at >= $4::timestamptz - ($3::text || ' days')::interval)
          OR (t.id IS NULL AND lower(e.event_status)='closed'
              AND e.scheduled_at >= $1::timestamptz - ($5::text || ' days')::interval)
        )
      GROUP BY e.provider_event_id,e.scheduled_at,e.event_status,r.event_status,r.verified,
               r.source_updated_at,r.received_at,r.provider_payload
      ORDER BY e.scheduled_at ASC
    `, [now, bufferMinutes, correctionWatchDays, now, maxLookbackDays]);
    return buildSoccerResultCandidateGroups(result.rows, { now, bufferMinutes, maxLookbackDays });
  });
}

async function flagSettledResultCorrectionForEvent(client, eventId, result, payload, receivedAt) {
  const settledTickets = await client.query(`
    WITH latest_settlement AS (
      SELECT DISTINCT ON (ticket_id) ticket_id,metadata
      FROM sportsbook_v2_settlement_revisions
      ORDER BY ticket_id,revision_no DESC
    )
    SELECT t.id AS ticket_id,t.reviewed_result_snapshot,ls.metadata,
           l.provider_event_id,l.period_code
    FROM sportsbook_v2_tickets t
    JOIN latest_settlement ls ON ls.ticket_id=t.id
    JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
    WHERE t.status <> 'OPEN'
      AND t.settled_at IS NOT NULL
      AND l.provider_event_id=$1
    FOR UPDATE OF t
  `, [eventId]);

  let flagged = 0;
  for (const row of settledTickets.rows) {
    const metadata = parsePayload(row.metadata);
    const settledRows = Array.isArray(metadata.resultPayloads) ? metadata.resultPayloads : [];
    const settled = settledRows.find(item => item.providerEventId === row.provider_event_id);
    const reviewedRows = Array.isArray(row.reviewed_result_snapshot)
      ? row.reviewed_result_snapshot
      : parsePayload(row.reviewed_result_snapshot);
    const reviewed = Array.isArray(reviewedRows)
      ? reviewedRows.find(item => item.providerEventId === row.provider_event_id)
      : null;
    if (!settled && !reviewed) continue;
    const current = buildSoccerResultSnapshot({
      provider_event_id: eventId,
      period_code: row.period_code,
      result_source: result.source,
      event_status: result.status,
      home_score: result.homeScore,
      away_score: result.awayScore,
      received_at: receivedAt,
      verified: result.verified === true,
      provider_payload: payload
    });
    if (!hasSettledSoccerResultChanged(reviewed || settled, current)) continue;
    const updated = await client.query(`
      UPDATE sportsbook_v2_tickets
      SET review_required=TRUE,
          review_reason='PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',
          review_detected_at=COALESCE(review_detected_at,now())
      WHERE id=$1 AND review_required=FALSE
      RETURNING id
    `, [row.ticket_id]);
    await client.query(`
      INSERT INTO sportsbook_v2_result_review_events(
        ticket_id,provider_event_id,review_reason,review_detected_at
      ) VALUES($1,regexp_replace($2,'^sr:match:','sr:sport_event:'),'PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT',$3)
      ON CONFLICT(ticket_id,provider_event_id) DO UPDATE
      SET review_reason=EXCLUDED.review_reason,
          review_detected_at=LEAST(
            sportsbook_v2_result_review_events.review_detected_at,
            EXCLUDED.review_detected_at
          )
    `, [row.ticket_id,eventId,receivedAt]);
    flagged += updated.rowCount;
  }
  return flagged;
}

async function flagOpenEventReviewForEvent(client, eventId, status) {
  const normalizedStatus = String(status || "").toLowerCase();
  if (!["abandoned", "postponed"].includes(normalizedStatus)) return 0;
  const reason = normalizedStatus === "abandoned"
    ? "PROVIDER_EVENT_ABANDONED"
    : "PROVIDER_EVENT_POSTPONED";
  const updated = await client.query(`
    WITH affected AS (
      SELECT DISTINCT t.id
      FROM sportsbook_v2_tickets t
      JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
      WHERE t.status='OPEN' AND l.provider_event_id=$1
    ), flagged AS (
      UPDATE sportsbook_v2_tickets t
      SET review_required=TRUE,
          review_reason=CASE WHEN t.review_required=FALSE THEN $2 ELSE t.review_reason END,
          review_detected_at=COALESCE(t.review_detected_at,now())
      FROM affected
      WHERE t.id=affected.id AND t.review_required=FALSE
      RETURNING t.id
    )
    INSERT INTO sportsbook_v2_result_review_events(
      ticket_id,provider_event_id,review_reason,review_detected_at
    )
    SELECT affected.id,regexp_replace($1,'^sr:match:','sr:sport_event:'),$2,now()
    FROM affected
    ON CONFLICT(ticket_id,provider_event_id) DO UPDATE
    SET review_reason=EXCLUDED.review_reason
    RETURNING ticket_id
  `, [eventId, reason]);
  return updated.rowCount;
}

export async function persistSoccerResultRevisions(results) {
  if (!Array.isArray(results)) throw new TypeError("SPORTSBOOK_RESULTS_INVALID");
  const { tx } = await import("./db.js");
  return tx(async client => {
    const receiptClock = await client.query("SELECT now() AS received_at");
    const databaseReceivedAt = receiptClock.rows[0].received_at;
    let inserted = 0;
    let duplicates = 0;
    let projected = 0;
    let verified = 0;
    let correctionReviewsFlagged = 0;
    let openEventReviewsFlagged = 0;
    for (const result of results) {
      // Provider generation time may be absent from Daily Summaries. Keep it NULL;
      // record local receipt time separately and never substitute it as provider time.
      const eventId = normalizeSportEventId(result?.eventId);
      if (!eventId) continue;
      const trackedEvent = await client.query(`
        SELECT provider_event_id FROM sportsbook_v2_events
        WHERE regexp_replace(provider_event_id, '^sr:match:', 'sr:sport_event:') = $1
        ORDER BY provider_event_id LIMIT 1
        FOR UPDATE
      `, [eventId]);
      if (!trackedEvent.rowCount) continue;
      const storageEventId = trackedEvent.rows[0].provider_event_id;
      const providerAt = result.providerGeneratedAt ? new Date(result.providerGeneratedAt) : null;
      // Use PostgreSQL time so result correction ordering is comparable to settled_at.
      const receivedAt = databaseReceivedAt;
      if (providerAt && !Number.isFinite(providerAt.getTime())) continue;

      const payload = JSON.stringify({
        ...(result.payload ?? {}),
        soccer_v4: {
          replaced_by: result.replacedBy ?? null,
          validation_required: result.validationRequired === true,
          validation_reason: result.validationReason ?? null,
          score_period: result.scorePeriod ?? "NORMAL_TIME",
          decided_by_fed: result.decidedByFederation === true,
          scout_abandoned: result.scoutAbandoned === true,
          total_home_score: result.totalHomeScore ?? null,
          total_away_score: result.totalAwayScore ?? null
        }
      });
      const revision = providerAt
        ? await client.query(`
            INSERT INTO sportsbook_v2_event_result_revisions(
              provider_event_id,result_source,event_status,home_score,away_score,
              provider_generated_at,received_at,verified,provider_payload
            )
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb
            WHERE EXISTS (SELECT 1 FROM sportsbook_v2_events WHERE provider_event_id=$1)
            ON CONFLICT (provider_event_id,result_source,provider_generated_at)
              WHERE provider_generated_at IS NOT NULL DO NOTHING
            RETURNING id
          `,[storageEventId,result.source,result.status,result.homeScore,result.awayScore,providerAt,receivedAt,result.verified===true,payload])
        : await client.query(`
            INSERT INTO sportsbook_v2_event_result_revisions(
              provider_event_id,result_source,event_status,home_score,away_score,
              provider_generated_at,received_at,verified,provider_payload
            )
            SELECT $1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb
            WHERE EXISTS (SELECT 1 FROM sportsbook_v2_events WHERE provider_event_id=$1)
            ON CONFLICT (provider_event_id,result_source,received_at)
              WHERE provider_generated_at IS NULL DO NOTHING
            RETURNING id
          `,[storageEventId,result.source,result.status,result.homeScore,result.awayScore,receivedAt,result.verified===true,payload]);
      if (!revision.rowCount) duplicates += 1;
      else inserted += 1;
      const projection = await client.query(`
        INSERT INTO sportsbook_v2_event_results(
          provider_event_id,result_source,event_status,home_score,away_score,source_updated_at,received_at,verified,provider_payload
        )
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb
        WHERE EXISTS (
          SELECT 1 FROM sportsbook_v2_events
          WHERE provider_event_id = $1
        )
        ON CONFLICT(provider_event_id) DO UPDATE SET
          result_source=excluded.result_source,event_status=excluded.event_status,
          home_score=excluded.home_score,away_score=excluded.away_score,
          source_updated_at=excluded.source_updated_at,received_at=excluded.received_at,
          verified=excluded.verified,provider_payload=excluded.provider_payload
        WHERE sportsbook_v2_event_results.received_at <= excluded.received_at
        RETURNING provider_event_id
      `,[storageEventId,result.source,result.status,result.homeScore,result.awayScore,providerAt,receivedAt,result.verified===true,payload]);
      if (projection.rowCount) {
        projected += 1;
        // Any post-settlement provider revision that changes the captured
        // snapshot enters Owner review, even while the new result is unverified.
        // Owner acknowledgement remains blocked until every leg is verified.
        correctionReviewsFlagged += await flagSettledResultCorrectionForEvent(
          client, storageEventId, result, payload, receivedAt
        );
        if (result.verified === true) {
          openEventReviewsFlagged += await flagOpenEventReviewForEvent(
            client, storageEventId, result.status
          );
        }
      }
      if (result.verified === true) verified += 1;
    }
    return { received: results.length, inserted, duplicates, projected, verified, correctionReviewsFlagged, openEventReviewsFlagged };
  });
}
