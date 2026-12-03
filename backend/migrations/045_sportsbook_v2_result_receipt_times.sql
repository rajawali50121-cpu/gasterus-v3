BEGIN;

-- Soccer Daily Summaries does not guarantee generated_at in every response.
-- Preserve provider source time as NULL and track local ingestion independently.
ALTER TABLE sportsbook_v2_event_results
  ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;

-- For legacy rows, recover the real local receipt time from the revision ledger.
-- source_updated_at is provider time and must never be copied into received_at.
-- If no revision exists, the historical receipt time is unknowable; use the
-- migration timestamp as an explicit conservative baseline, not provider time.
UPDATE sportsbook_v2_event_results current_result
SET received_at = COALESCE(
  (
    SELECT MAX(revision.received_at)
    FROM sportsbook_v2_event_result_revisions revision
    WHERE revision.provider_event_id = current_result.provider_event_id
      AND revision.result_source = current_result.result_source
  ),
  now()
)
WHERE current_result.received_at IS NULL;

ALTER TABLE sportsbook_v2_event_results
  ALTER COLUMN received_at SET DEFAULT now(),
  ALTER COLUMN received_at SET NOT NULL,
  ALTER COLUMN source_updated_at DROP NOT NULL;

CREATE INDEX IF NOT EXISTS sportsbook_v2_event_results_received_at_idx
  ON sportsbook_v2_event_results(received_at DESC);

-- Keep every received Soccer result version auditable even when the provider
-- omits generated_at; receipt time is not misrepresented as provider time.
CREATE UNIQUE INDEX IF NOT EXISTS sportsbook_v2_result_revisions_receipt_version_uq
  ON sportsbook_v2_event_result_revisions(provider_event_id,result_source,received_at)
  WHERE provider_generated_at IS NULL;

COMMIT;
