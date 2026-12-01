BEGIN;

-- Register the internal settlement contracts so verified provider mappings can
-- enable these markets without inventing provider IDs, names or specifiers.
-- They remain disabled until an exact Trial payload has been reviewed.
INSERT INTO sportsbook_v2_market_catalog(
  market_code,sport_id,display_name,settlement_rule,enabled,mapping_version
) VALUES
  ('SOCCER_ASIAN_HANDICAP_2WAY','sr:sport:1','Asian Handicap','SOCCER_ASIAN_HANDICAP_2WAY',FALSE,1),
  ('SOCCER_TOTALS_2WAY','sr:sport:1','Totals','SOCCER_TOTALS_2WAY',FALSE,1)
ON CONFLICT(market_code) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM sportsbook_v2_market_catalog
    WHERE market_code IN ('SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')
      AND (
        sport_id <> 'sr:sport:1'
        OR settlement_rule <> market_code
      )
  ) THEN
    RAISE EXCEPTION 'Soccer Asian Handicap/Totals settlement catalog conflicts with the GASTERUS contract';
  END IF;
END $$;

COMMIT;
