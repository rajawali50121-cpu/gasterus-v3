BEGIN;

-- Production uses the OC US/MAGIC_CRAWLERS pipeline. Its observed payload
-- has not supplied Soccer HT markets 60/66/68. Those candidates were derived
-- from the OC Core catalogue, which is not available to this API key.
-- Preserve historical tickets and settlement contracts; disable only these
-- unsupported provider mappings.
UPDATE sportsbook_v2_provider_market_mappings
SET mapping_status='PENDING',
    enabled=FALSE,
    mapping_version=1,
    provider_definition =
      (COALESCE(provider_definition,'{}'::jsonb)
        - 'official_reference'
        - 'verification_source'
        - 'observed_provider_event_id'
        - 'observed_book_id'
        - 'observed_line_value'
        - 'observed_outcome_types'
        - 'observed_snapshot_at'
        - 'verified_at')
      || jsonb_build_object(
        'source_status','unsupported_for_current_api_key',
        'disabled_reason','OC Core catalogue is not available to this API key; no Soccer HT odds observed in current OC US feed',
        'disabled_by_migration',58
      ),
    updated_at=now()
WHERE provider_product='oddscomparison-prematch-v2'
  AND sport_id='sr:sport:1'
  AND period_code='HT'
  AND provider_market_id IN ('sr:market:60','sr:market:66','sr:market:68');

-- Fail closed: keep the worker's existing call site compatible, but prevent
-- snapshots or inferred labels from promoting unsupported HT candidates.
CREATE OR REPLACE FUNCTION public.activate_observed_soccer_ht_mappings()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN 0;
END;
$$;

COMMIT;
