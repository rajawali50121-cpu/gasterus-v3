BEGIN;

-- Migrations 056/057 are immutable historical records. This corrective
-- migration retires their OC Core-derived Soccer HT candidates from the
-- active Odds Comparison v2 pipeline. The current production key uses OC US
-- (MAGIC_CRAWLERS), which does not supply Soccer HT markets 60/66/68.
-- Keep historical ticket legs and Soccer v4 period-score settlement intact.
UPDATE sportsbook_v2_provider_market_mappings
SET mapping_status='PENDING',
    enabled=FALSE,
    mapping_version=1,
    provider_definition=(
      COALESCE(provider_definition,'{}'::jsonb)
      - ARRAY[
        'verification_source',
        'observed_provider_event_id',
        'observed_book_id',
        'observed_line_value',
        'observed_outcome_types',
        'observed_snapshot_at',
        'verified_at',
        'official_reference'
      ]::text[]
    ) || jsonb_build_object(
      'disabled_reason','OC_US_V2_DOES_NOT_PROVIDE_SOCCER_HT_MARKETS',
      'source_status','retired_pending_a_verified_supported_provider_source',
      'settlement_period','HT'
    ),
    updated_at=now()
WHERE provider_product='oddscomparison-prematch-v2'
  AND sport_id='sr:sport:1'
  AND period_code='HT';

-- Prevent old promotion functions from re-enabling the retired v2 candidates.
DROP FUNCTION IF EXISTS public.activate_observed_soccer_ht_mappings();
DROP FUNCTION IF EXISTS public.activate_observed_soccer_ht_mappings_strict_v1();

COMMIT;
