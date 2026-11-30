BEGIN;

-- Persist the exact provider result snapshot an owner has reviewed. This gives
-- subsequent result polls a stable comparison baseline and prevents the same
-- unchanged correction from re-entering the review queue on every poll.
ALTER TABLE sportsbook_v2_tickets
  ADD COLUMN IF NOT EXISTS reviewed_result_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
