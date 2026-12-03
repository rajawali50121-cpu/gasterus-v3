BEGIN;

-- Official Odds Comparison prematch v2 market catalogue:
-- market 16 = two-way handicap (home_handicap / away_handicap; line from handicap)
-- market 18 = totals (over / under; line from total)
-- Both were checked against the live Trial payload: Soccer sr:sport:1,
-- non-live, no market specifiers, FT, and the exact outcome identifiers below.
-- Three-way handicap market 14 and Draw No Bet market 2 remain disabled.

INSERT INTO sportsbook_v2_provider_market_mappings(
  provider_product,sport_id,provider_market_id,provider_market_name,period_code,
  market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
) VALUES
(
  'oddscomparison-prematch-v2','sr:sport:1','sr:market:16','handicap','FT',
  'SOCCER_ASIAN_HANDICAP_2WAY','PENDING',FALSE,
  '{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","requires_live_payload_review":true,"specifiers":"","outcome_types":["home_handicap","away_handicap"],"line_field":"handicap","settlement_period":"FT","official_reference":"https://developer.sportradar.com/oddscomparison/docs/oc-core-overview"}'::jsonb,
  1
),
(
  'oddscomparison-prematch-v2','sr:sport:1','sr:market:18','total','FT',
  'SOCCER_TOTALS_2WAY','PENDING',FALSE,
  '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","requires_live_payload_review":true,"specifiers":"","outcome_types":["over","under"],"line_field":"total","settlement_period":"FT","official_reference":"https://developer.sportradar.com/oddscomparison/docs/oc-core-overview"}'::jsonb,
  1
)
ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
DO NOTHING;

UPDATE sportsbook_v2_provider_market_mappings
SET mapping_status='VERIFIED',
    enabled=TRUE,
    outcomes='{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb,
    provider_definition=provider_definition || jsonb_build_object(
      'specifiers','',
      'verification_source','production_trial_payload',
      'observed_sport_id','sr:sport:1',
      'observed_market_id','sr:market:16',
      'observed_market_name','handicap',
      'observed_live',FALSE,
      'observed_specifiers',NULL,
      'observed_outcome_types',jsonb_build_array('home_handicap','away_handicap'),
      'line_field','handicap',
      'settlement_period','FT',
      'verified_at',now()
    ),
    mapping_version=2,
    updated_at=now()
WHERE provider_product='oddscomparison-prematch-v2'
  AND sport_id='sr:sport:1'
  AND provider_market_id='sr:market:16'
  AND provider_market_name='handicap'
  AND period_code='FT'
  AND market_code='SOCCER_ASIAN_HANDICAP_2WAY'
  AND mapping_status='PENDING'
  AND enabled=FALSE
  AND outcomes='{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb;

UPDATE sportsbook_v2_provider_market_mappings
SET mapping_status='VERIFIED',
    enabled=TRUE,
    outcomes='{"OVER":"OVER","UNDER":"UNDER"}'::jsonb,
    provider_definition=provider_definition || jsonb_build_object(
      'specifiers','',
      'verification_source','production_trial_payload',
      'observed_sport_id','sr:sport:1',
      'observed_market_id','sr:market:18',
      'observed_market_name','total',
      'observed_live',FALSE,
      'observed_specifiers',NULL,
      'observed_outcome_types',jsonb_build_array('over','under'),
      'line_field','total',
      'settlement_period','FT',
      'verified_at',now()
    ),
    mapping_version=2,
    updated_at=now()
WHERE provider_product='oddscomparison-prematch-v2'
  AND sport_id='sr:sport:1'
  AND provider_market_id='sr:market:18'
  AND provider_market_name='total'
  AND period_code='FT'
  AND market_code='SOCCER_TOTALS_2WAY'
  AND mapping_status='PENDING'
  AND enabled=FALSE
  AND outcomes='{"OVER":"OVER","UNDER":"UNDER"}'::jsonb;

UPDATE sportsbook_v2_market_catalog catalog
SET enabled=TRUE,mapping_version=2,updated_at=now()
WHERE catalog.market_code='SOCCER_ASIAN_HANDICAP_2WAY'
  AND catalog.sport_id='sr:sport:1'
  AND catalog.settlement_rule='SOCCER_ASIAN_HANDICAP_2WAY'
  AND EXISTS (
    SELECT 1 FROM sportsbook_v2_provider_market_mappings mapping
    WHERE mapping.provider_product='oddscomparison-prematch-v2'
      AND mapping.sport_id='sr:sport:1'
      AND mapping.provider_market_id='sr:market:16'
      AND mapping.provider_market_name='handicap'
      AND mapping.period_code='FT'
      AND mapping.market_code=catalog.market_code
      AND mapping.mapping_status='VERIFIED'
      AND mapping.enabled=TRUE
      AND mapping.outcomes='{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb
  );

UPDATE sportsbook_v2_market_catalog catalog
SET enabled=TRUE,mapping_version=2,updated_at=now()
WHERE catalog.market_code='SOCCER_TOTALS_2WAY'
  AND catalog.sport_id='sr:sport:1'
  AND catalog.settlement_rule='SOCCER_TOTALS_2WAY'
  AND EXISTS (
    SELECT 1 FROM sportsbook_v2_provider_market_mappings mapping
    WHERE mapping.provider_product='oddscomparison-prematch-v2'
      AND mapping.sport_id='sr:sport:1'
      AND mapping.provider_market_id='sr:market:18'
      AND mapping.provider_market_name='total'
      AND mapping.period_code='FT'
      AND mapping.market_code=catalog.market_code
      AND mapping.mapping_status='VERIFIED'
      AND mapping.enabled=TRUE
      AND mapping.outcomes='{"OVER":"OVER","UNDER":"UNDER"}'::jsonb
  );

DO $$
BEGIN
  IF (
    SELECT COUNT(*)
    FROM sportsbook_v2_provider_market_mappings mapping
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=mapping.market_code
    WHERE mapping.provider_product='oddscomparison-prematch-v2'
      AND mapping.sport_id='sr:sport:1'
      AND mapping.period_code='FT'
      AND mapping.mapping_status='VERIFIED'
      AND mapping.enabled=TRUE
      AND catalog.enabled=TRUE
      AND (
        (mapping.provider_market_id='sr:market:16'
          AND mapping.provider_market_name='handicap'
          AND mapping.market_code='SOCCER_ASIAN_HANDICAP_2WAY'
          AND mapping.mapping_version=2
          AND mapping.provider_definition->>'specifiers'=''
          AND mapping.provider_definition->>'verification_source'='production_trial_payload'
          AND mapping.outcomes='{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb)
        OR
        (mapping.provider_market_id='sr:market:18'
          AND mapping.provider_market_name='total'
          AND mapping.market_code='SOCCER_TOTALS_2WAY'
          AND mapping.mapping_version=2
          AND mapping.provider_definition->>'specifiers'=''
          AND mapping.provider_definition->>'verification_source'='production_trial_payload'
          AND mapping.outcomes='{"OVER":"OVER","UNDER":"UNDER"}'::jsonb)
      )
  ) <> 2 THEN
    RAISE EXCEPTION 'Soccer FT Asian Handicap/Totals provider mapping verification failed';
  END IF;
END $$;

COMMIT;
