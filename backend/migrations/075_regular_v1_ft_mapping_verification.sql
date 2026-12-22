BEGIN;

-- Regular v1 mappings are identity/contract evidence only. They never supply
-- member prices; the internal GASTERUS model is the sole pricing authority.
INSERT INTO sportsbook_v2_provider_market_mappings(
  provider_product,sport_id,provider_market_id,provider_market_name,period_code,
  market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
) VALUES
(
  'oddscomparison-regular-v1','sr:sport:1','2','3way','FT',
  'SOCCER_1X2_3WAY','PENDING',FALSE,
  '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb,
  '{"source":"official_odds_comparison_regular_v1","odds_type_id":2,"requires_observed_complete_market":true,"pricing_role":"benchmark_only"}'::jsonb,
  1
),
(
  'oddscomparison-regular-v1','sr:sport:1','3','total','FT',
  'SOCCER_TOTALS_2WAY','PENDING',FALSE,
  '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb,
  '{"source":"official_odds_comparison_regular_v1","odds_type_id":3,"requires_observed_complete_market":true,"pricing_role":"benchmark_only","line_required":true}'::jsonb,
  1
),
(
  'oddscomparison-regular-v1','sr:sport:1','5','asian_handicap','FT',
  'SOCCER_ASIAN_HANDICAP_2WAY','PENDING',FALSE,
  '{"HOME":"HOME","AWAY":"AWAY"}'::jsonb,
  '{"source":"official_odds_comparison_regular_v1","odds_type_id":5,"requires_observed_complete_market":true,"pricing_role":"benchmark_only","opposite_handicap_lines_required":true}'::jsonb,
  1
)
ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
DO NOTHING;

CREATE OR REPLACE FUNCTION public.activate_observed_regular_v1_ft_mappings()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  affected INTEGER := 0;
BEGIN
  UPDATE sportsbook_v2_provider_market_mappings mapping
  SET mapping_status='VERIFIED',
      enabled=TRUE,
      mapping_version=GREATEST(mapping.mapping_version,1)+1,
      provider_definition=COALESCE(mapping.provider_definition,'{}'::jsonb) ||
        jsonb_build_object(
          'verification_source','observed_regular_v1_schedule_payload',
          'observed_market_id',mapping.provider_market_id,
          'observed_market_name',mapping.provider_market_name,
          'verified_at',now()
        ),
      updated_at=now()
  WHERE mapping.provider_product='oddscomparison-regular-v1'
    AND mapping.sport_id='sr:sport:1'
    AND mapping.period_code='FT'
    AND mapping.provider_market_id IN ('2','3','5')
    AND mapping.mapping_status='PENDING'
    AND mapping.enabled=FALSE
    AND EXISTS (
      SELECT 1
      FROM sportsbook_v2_markets market
      JOIN sportsbook_v2_events event
        ON event.provider_event_id=market.provider_event_id
      JOIN sportsbook_v2_prices price
        ON price.provider_event_id=market.provider_event_id
       AND price.provider_market_key=market.provider_market_key
      WHERE market.provider_market_id=mapping.provider_market_id
        AND market.market_name=mapping.provider_market_name
        AND market.provider_market_key LIKE 'regular-v1:'||mapping.provider_market_id||'|%'
        AND market.is_active=TRUE
        AND market.is_live=FALSE
        AND market.snapshot_at>now()-interval '24 hours'
        AND event.sport_id='sr:sport:1'
        AND lower(event.event_status)='not_started'
        AND COALESCE((event.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE
        AND price.provider_market_id=mapping.provider_market_id
        AND price.provider_book_id IS NOT NULL
        AND price.is_active=TRUE
        AND price.odds_decimal>1
        AND price.received_at>now()-interval '24 hours'
        AND (mapping.provider_market_id NOT IN ('3','5')
             OR price.line_value ~ '^-?[0-9]+(\\.[0-9]+)?
      HAVING CASE mapping.provider_market_id
        WHEN '2' THEN
          COUNT(DISTINCT lower(price.outcome_type))=3
          AND BOOL_AND(lower(price.outcome_type) IN ('home','draw','away'))
        WHEN '3' THEN
          COUNT(DISTINCT lower(price.outcome_type))=2
          AND BOOL_AND(lower(price.outcome_type) IN ('over','under'))
          AND BOOL_AND(NULLIF(price.line_value,'') IS NOT NULL)
        WHEN '5' THEN
          COUNT(DISTINCT lower(price.outcome_type))=2
          AND BOOL_AND(lower(price.outcome_type) IN ('home','away'))
          AND BOOL_AND(price.line_value ~ '^-?[0-9]+(\\.[0-9]+)?$')
          AND ABS(SUM(CASE WHEN lower(price.outcome_type)='home'
                           THEN price.line_value::numeric ELSE 0 END)
                + SUM(CASE WHEN lower(price.outcome_type)='away'
                           THEN price.line_value::numeric ELSE 0 END))<0.000001
        ELSE FALSE
      END
    );
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;

COMMIT;
)
      GROUP BY market.provider_event_id,market.provider_market_key,price.provider_book_id,
        CASE WHEN mapping.provider_market_id='3' THEN price.line_value ELSE NULL END,
        CASE WHEN mapping.provider_market_id='5' THEN ABS(price.line_value::numeric) ELSE NULL END
      HAVING CASE mapping.provider_market_id
        WHEN '2' THEN
          COUNT(DISTINCT lower(price.outcome_type))=3
          AND BOOL_AND(lower(price.outcome_type) IN ('home','draw','away'))
        WHEN '3' THEN
          COUNT(DISTINCT lower(price.outcome_type))=2
          AND BOOL_AND(lower(price.outcome_type) IN ('over','under'))
          AND BOOL_AND(NULLIF(price.line_value,'') IS NOT NULL)
        WHEN '5' THEN
          COUNT(DISTINCT lower(price.outcome_type))=2
          AND BOOL_AND(lower(price.outcome_type) IN ('home','away'))
          AND BOOL_AND(price.line_value ~ '^-?[0-9]+(\\.[0-9]+)?$')
          AND ABS(SUM(CASE WHEN lower(price.outcome_type)='home'
                           THEN price.line_value::numeric ELSE 0 END)
                + SUM(CASE WHEN lower(price.outcome_type)='away'
                           THEN price.line_value::numeric ELSE 0 END))<0.000001
        ELSE FALSE
      END
    );
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;

COMMIT;
