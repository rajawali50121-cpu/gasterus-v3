BEGIN;

ALTER TABLE sportsbook_v2_ticket_legs
  ADD COLUMN IF NOT EXISTS provider_product TEXT;

-- Regular v1 HT is a distinct provider contract, not a Prematch v2 sr:market.
INSERT INTO sportsbook_v2_provider_market_mappings(
  provider_product,sport_id,provider_market_id,provider_market_name,period_code,
  market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
) VALUES(
  'oddscomparison-regular-v1',
  'sr:sport:1',
  '102',
  '1x2_half_time',
  'HT',
  'SOCCER_1X2_3WAY',
  'PENDING',
  FALSE,
  '{"home":"HOME","draw":"DRAW","away":"AWAY"}'::jsonb,
  '{"source":"official_odds_comparison_regular_v1","odds_type_id":102,"requires_observed_complete_market":true,"settlement_period":"HT","outcome_types":["home","draw","away"]}'::jsonb,
  1
)
ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
DO NOTHING;

CREATE OR REPLACE FUNCTION public.activate_observed_regular_v1_ht_mappings()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  affected INTEGER := 0;
BEGIN
  UPDATE sportsbook_v2_provider_market_mappings mapping
  SET mapping_status='VERIFIED',
      enabled=TRUE,
      outcomes='{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb,
      mapping_version=GREATEST(mapping.mapping_version,1)+1,
      provider_definition=COALESCE(mapping.provider_definition,'{}'::jsonb) ||
        jsonb_build_object(
          'verification_source','observed_regular_v1_schedule_payload',
          'observed_market_id','102',
          'observed_market_name','1x2_half_time',
          'observed_outcome_types',jsonb_build_array('home','draw','away'),
          'verified_at',now()
        ),
      updated_at=now()
  WHERE mapping.provider_product='oddscomparison-regular-v1'
    AND mapping.sport_id='sr:sport:1'
    AND mapping.provider_market_id='102'
    AND mapping.provider_market_name='1x2_half_time'
    AND mapping.period_code='HT'
    AND mapping.market_code='SOCCER_1X2_3WAY'
    AND mapping.mapping_status='PENDING'
    AND mapping.enabled=FALSE
    AND EXISTS (
      SELECT 1
      FROM sportsbook_v2_markets market
      JOIN sportsbook_v2_events event ON event.provider_event_id=market.provider_event_id
      JOIN sportsbook_v2_prices price
        ON price.provider_event_id=market.provider_event_id
       AND price.provider_market_key=market.provider_market_key
      WHERE market.provider_market_key='regular-v1:102|1x2_half_time'
        AND market.provider_market_id='102'
        AND market.market_name='1x2_half_time'
        AND market.is_active=TRUE
        AND market.is_live=FALSE
        AND event.sport_id='sr:sport:1'
        AND COALESCE(event.provider_payload->'regularV1'->>'eventStatus',event.event_status)='not_started'
        AND COALESCE((event.provider_payload->'regularV1'->>'startTimeConfirmed')::boolean,FALSE)=TRUE
        AND price.is_active=TRUE
        AND price.odds_decimal > 1
      GROUP BY event.provider_event_id,market.provider_market_key,price.provider_book_id
      HAVING COUNT(DISTINCT lower(price.outcome_type))=3
         AND BOOL_AND(lower(price.outcome_type) IN ('home','draw','away'))
    );
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;

COMMIT;
