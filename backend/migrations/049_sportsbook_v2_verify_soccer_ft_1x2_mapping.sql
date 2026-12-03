BEGIN;

-- Promote the exact Soccer FT 1X2 mapping only after the production Trial
-- payload was inspected: sport sr:sport:1, market sr:market:1 / "1x2",
-- non-live, no period specifier, and the three observed outcomes home/draw/away.
-- Official OC Core market catalogue distinguishes market 1 (1x2) from
-- market 60 (1st half 1x2). Keep outcome keys uppercase because the runtime
-- resolver normalizes provider outcome types to uppercase before lookup.
UPDATE sportsbook_v2_provider_market_mappings
SET mapping_status='VERIFIED',
    enabled=TRUE,
    outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb,
    provider_definition=provider_definition || jsonb_build_object(
      'specifiers','',
      'verification_source','production_trial_payload',
      'observed_sport_id','sr:sport:1',
      'observed_market_id','sr:market:1',
      'observed_market_name','1x2',
      'observed_live',FALSE,
      'observed_outcome_types',jsonb_build_array('home','draw','away'),
      'verified_at',now()
    ),
    mapping_version=2,
    updated_at=now()
WHERE provider_product='oddscomparison-prematch-v2'
  AND sport_id='sr:sport:1'
  AND provider_market_id='sr:market:1'
  AND provider_market_name='1x2'
  AND period_code='FT'
  AND market_code='SOCCER_1X2_3WAY'
  AND mapping_status='PENDING'
  AND enabled=FALSE
  AND outcomes->>'home'='HOME'
  AND outcomes->>'draw'='DRAW'
  AND outcomes->>'away'='AWAY';

UPDATE sportsbook_v2_market_catalog catalog
SET enabled=TRUE,mapping_version=2,updated_at=now()
WHERE catalog.market_code='SOCCER_1X2_3WAY'
  AND catalog.sport_id='sr:sport:1'
  AND catalog.settlement_rule='SOCCER_1X2_3WAY'
  AND EXISTS (
    SELECT 1
    FROM sportsbook_v2_provider_market_mappings mapping
    WHERE mapping.market_code=catalog.market_code
      AND mapping.provider_product='oddscomparison-prematch-v2'
      AND mapping.sport_id='sr:sport:1'
      AND mapping.provider_market_id='sr:market:1'
      AND mapping.provider_market_name='1x2'
      AND mapping.period_code='FT'
      AND mapping.mapping_status='VERIFIED'
      AND mapping.enabled=TRUE
      AND mapping.outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM sportsbook_v2_provider_market_mappings mapping
    JOIN sportsbook_v2_market_catalog catalog ON catalog.market_code=mapping.market_code
    WHERE mapping.provider_product='oddscomparison-prematch-v2'
      AND mapping.sport_id='sr:sport:1'
      AND mapping.provider_market_id='sr:market:1'
      AND mapping.provider_market_name='1x2'
      AND mapping.period_code='FT'
      AND mapping.market_code='SOCCER_1X2_3WAY'
      AND mapping.mapping_status='VERIFIED'
      AND mapping.enabled=TRUE
      AND mapping.outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb
      AND catalog.enabled=TRUE
    )
  THEN
    RAISE EXCEPTION 'Official Soccer FT 1X2 mapping promotion failed validation';
  END IF;
END $$;

COMMIT;
