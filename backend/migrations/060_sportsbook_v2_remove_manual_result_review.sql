-- Retire the owner-operated result-review workflow.
-- Unresolved provider results are kept in the automatic Soccer v4 polling loop.
-- Provider-confirmed terminal events are settled automatically by the sportsbook engine.
DROP INDEX IF EXISTS sportsbook_v2_ticket_review_queue_idx;

ALTER TABLE sportsbook_v2_tickets
  DROP COLUMN IF EXISTS review_required,
  DROP COLUMN IF EXISTS review_reason,
  DROP COLUMN IF EXISTS review_detected_at,
  DROP COLUMN IF EXISTS reviewed_at,
  DROP COLUMN IF EXISTS reviewed_by,
  DROP COLUMN IF EXISTS review_note,
  DROP COLUMN IF EXISTS reviewed_result_snapshot;
