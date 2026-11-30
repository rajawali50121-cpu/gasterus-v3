BEGIN;

-- Persist the exact provider result snapshot an owner has reviewed. This gives
-- subsequent result polls a stable comparison baseline and prevents the same
-- unchanged correction from re-entering the review queue on every poll.
ALTER TABLE sportsbook_v2_tickets
  ADD COLUMN IF NOT EXISTS reviewed_result_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Older acknowledgements never persisted the result they reviewed. Reopen
-- those tickets for a fresh owner review rather than assuming the current
-- provider result matches the historic reviewed state.
UPDATE sportsbook_v2_tickets
SET review_required=TRUE,
    review_reason='LEGACY_REVIEW_BASELINE_MISSING',
    review_detected_at=COALESCE(review_detected_at,now())
WHERE reviewed_at IS NOT NULL
  AND reviewed_result_snapshot='[]'::jsonb
  AND review_required=FALSE;

COMMIT;
