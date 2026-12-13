BEGIN;

-- Keep review state at ticket level for Owner workflow, but record the exact
-- provider event(s) that caused the review so unrelated fixtures remain bettable.
CREATE TABLE IF NOT EXISTS sportsbook_v2_result_review_events (
  ticket_id UUID NOT NULL REFERENCES sportsbook_v2_tickets(id) ON DELETE CASCADE,
  provider_event_id TEXT NOT NULL,
  review_reason TEXT NOT NULL,
  review_detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(ticket_id,provider_event_id)
);

CREATE INDEX IF NOT EXISTS sportsbook_v2_result_review_events_event_idx
  ON sportsbook_v2_result_review_events(provider_event_id,review_detected_at DESC);

-- Backfill only the event(s) with a result revision received after settlement.
INSERT INTO sportsbook_v2_result_review_events(
  ticket_id,provider_event_id,review_reason,review_detected_at
)
SELECT DISTINCT t.id,regexp_replace(l.provider_event_id,'^sr:match:','sr:sport_event:'),
       COALESCE(t.review_reason,'PROVIDER_RESULT_CHANGED_AFTER_SETTLEMENT'),
       COALESCE(t.review_detected_at,now())
FROM sportsbook_v2_tickets t
JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
JOIN sportsbook_v2_event_result_revisions r ON r.provider_event_id=l.provider_event_id
WHERE t.review_required=TRUE
  AND t.status <> 'OPEN'
  AND t.settled_at IS NOT NULL
  AND r.received_at > t.settled_at
ON CONFLICT(ticket_id,provider_event_id) DO NOTHING;

-- Existing open postponed/abandoned reviews are also scoped to their exact event.
INSERT INTO sportsbook_v2_result_review_events(
  ticket_id,provider_event_id,review_reason,review_detected_at
)
SELECT DISTINCT t.id,regexp_replace(l.provider_event_id,'^sr:match:','sr:sport_event:'),t.review_reason,COALESCE(t.review_detected_at,now())
FROM sportsbook_v2_tickets t
JOIN sportsbook_v2_ticket_legs l ON l.ticket_id=t.id
JOIN sportsbook_v2_event_results r ON r.provider_event_id=l.provider_event_id
WHERE t.review_required=TRUE
  AND t.status='OPEN'
  AND t.review_reason IN ('PROVIDER_EVENT_ABANDONED','PROVIDER_EVENT_POSTPONED')
  AND r.verified=TRUE
  AND lower(r.event_status) IN ('abandoned','postponed')
ON CONFLICT(ticket_id,provider_event_id) DO NOTHING;

COMMIT;
