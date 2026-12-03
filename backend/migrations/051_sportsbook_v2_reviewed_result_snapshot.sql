BEGIN;

-- Store the exact provider result snapshot reviewed by an OWNER. Subsequent
-- result polling compares against this acknowledged baseline so an unchanged
-- result does not reopen the correction queue on every receipt.
ALTER TABLE sportsbook_v2_tickets
  ADD COLUMN IF NOT EXISTS reviewed_result_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Earlier acknowledgements did not persist the reviewed result. Reopen those
-- historical reviews instead of assuming the current provider result matches.
UPDATE sportsbook_v2_tickets
SET review_required=TRUE,
    review_reason='LEGACY_REVIEW_BASELINE_MISSING',
    review_detected_at=COALESCE(review_detected_at,now())
WHERE reviewed_at IS NOT NULL
  AND reviewed_result_snapshot='[]'::jsonb
  AND review_required=FALSE;

COMMIT;
