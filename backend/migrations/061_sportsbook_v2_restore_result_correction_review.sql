BEGIN;

ALTER TABLE sportsbook_v2_tickets
  ADD COLUMN IF NOT EXISTS review_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS review_reason TEXT,
  ADD COLUMN IF NOT EXISTS review_detected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reviewed_by UUID,
  ADD COLUMN IF NOT EXISTS review_note TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_result_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS sportsbook_v2_ticket_review_queue_idx
  ON sportsbook_v2_tickets(review_detected_at DESC)
  WHERE review_required=TRUE;

-- Re-open settlement records that received any later provider result revision
-- after the review columns were retired. This is intentionally conservative:
-- unchanged provider snapshots may enter the review queue, but no financial
-- correction is ever applied automatically.
UPDATE sportsbook_v2_tickets t
SET review_required=TRUE,
    review_reason='LEGACY_POST_SETTLEMENT_RESULT_REQUIRES_REVIEW',
    review_detected_at=COALESCE(t.review_detected_at,now())
WHERE t.status <> 'OPEN'
  AND t.settled_at IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM sportsbook_v2_ticket_legs l
    JOIN sportsbook_v2_event_result_revisions r
      ON r.provider_event_id=l.provider_event_id
    WHERE l.ticket_id=t.id
      AND r.received_at > t.settled_at
  );

COMMIT;
