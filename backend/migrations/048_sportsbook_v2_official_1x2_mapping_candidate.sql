BEGIN;

-- Seed only the official Soccer full-time 1X2 contract as an unapproved
-- candidate. Never auto-enable a provider mapping from documentation alone:
-- production payload review is still required before betting can be enabled.
INSERT INTO sportsbook_v2_market_catalog(
  market_code,sport_id,display_name,settlement_rule,enabled,mapping_version
) VALUES(
  'SOCCER_1X2_3WAY','sr:sport:1','Full Time 1X2','SOCCER_1X2_3WAY',FALSE,1
)
ON CONFLICT(market_code) DO NOTHING;

INSERT INTO sportsbook_v2_provider_market_mappings(
  provider_product,sport_id,provider_market_id,provider_market_name,period_code,
  market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
) VALUES(
  'oddscomparison-prematch-v2',
  'sr:sport:1',
  'sr:market:1',
  '1x2',
  'FT',
  'SOCCER_1X2_3WAY',
  'PENDING',
  FALSE,
  '{"home":"HOME","draw":"DRAW","away":"AWAY"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","requires_live_payload_review":true,"outcome_types":["home","draw","away"]}'::jsonb,
  1
)
ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
DO NOTHING;

COMMIT;
