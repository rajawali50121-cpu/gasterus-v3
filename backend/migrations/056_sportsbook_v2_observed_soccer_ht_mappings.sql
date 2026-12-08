BEGIN;

-- Seed only the three first-half markets with existing GASTERUS settlement
-- contracts. Documentation identifies the IDs/names; it does NOT prove that
-- the production Trial feed supplies them. Keep every candidate disabled until
-- a complete, active, prematch bookmaker outcome set is observed in our DB.
INSERT INTO sportsbook_v2_provider_market_mappings(
  provider_product,sport_id,provider_market_id,provider_market_name,period_code,
  market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
) VALUES
(
  'oddscomparison-prematch-v2','sr:sport:1','sr:market:60','1st half 1x2','HT',
  'SOCCER_1X2_3WAY','PENDING',FALSE,
  '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","specifiers":"","requires_observed_prematch_odds":true,"settlement_period":"HT","official_reference":"https://developer.sportradar.com/odds/reference/oc-core-overview"}'::jsonb,
  1
),
(
  'oddscomparison-prematch-v2','sr:sport:1','sr:market:66','1st half handicap','HT',
  'SOCCER_ASIAN_HANDICAP_2WAY','PENDING',FALSE,
  '{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","specifiers":"","requires_observed_prematch_odds":true,"line_field":"handicap","settlement_period":"HT","official_reference":"https://developer.sportradar.com/odds/reference/oc-core-overview"}'::jsonb,
  1
),
(
  'oddscomparison-prematch-v2','sr:sport:1','sr:market:68','1st half total','HT',
  'SOCCER_TOTALS_2WAY','PENDING',FALSE,
  '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb,
  '{"source":"official_odds_comparison_prematch_v2","specifiers":"","requires_observed_prematch_odds":true,"line_field":"total","settlement_period":"HT","official_reference":"https://developer.sportradar.com/odds/reference/oc-core-overview"}'::jsonb,
  1
)
ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
DO NOTHING;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM sportsbook_v2_provider_market_mappings
    WHERE provider_product='oddscomparison-prematch-v2'
      AND sport_id='sr:sport:1'
      AND period_code='HT'
      AND provider_market_id IN ('sr:market:60','sr:market:66','sr:market:68')
      AND (
        (provider_market_id='sr:market:60' AND
          (provider_market_name<>'1st half 1x2' OR market_code<>'SOCCER_1X2_3WAY'))
        OR (provider_market_id='sr:market:66' AND
          (provider_market_name<>'1st half handicap' OR market_code<>'SOCCER_ASIAN_HANDICAP_2WAY'))
        OR (provider_market_id='sr:market:68' AND
          (provider_market_name<>'1st half total' OR market_code<>'SOCCER_TOTALS_2WAY'))
      )
  ) THEN
    RAISE EXCEPTION 'Conflicting Soccer HT provider mapping exists; refusing automatic activation';
  END IF;
END $$;

-- Promotion is evidence-driven. For 1X2, all three outcomes must be active
-- for the same event/market/book. For handicap and total, both sides must be
-- active for the same event/market/book/line. A docs-only candidate stays
-- PENDING and cannot make a price bettable.
CREATE OR REPLACE FUNCTION public.activate_observed_soccer_ht_mappings()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  activated_count INTEGER := 0;
BEGIN
  WITH observed_groups AS (
    SELECT
      m.provider_market_id,
      m.market_name AS provider_market_name,
      COALESCE(m.provider_payload->>'specifiers','') AS specifiers,
      m.provider_event_id,
      m.provider_market_key,
      p.provider_book_id,
      CASE
        WHEN m.provider_market_id='sr:market:60' THEN NULL
        WHEN m.provider_market_id='sr:market:66' THEN ABS(p.line_value::numeric)
        ELSE p.line_value::numeric
      END AS line_value,
      m.snapshot_at,
      ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) AS outcome_types
    FROM sportsbook_v2_markets m
    JOIN sportsbook_v2_events e
      ON e.provider_event_id=m.provider_event_id
    JOIN sportsbook_v2_prices p
      ON p.provider_event_id=m.provider_event_id
     AND p.provider_market_key=m.provider_market_key
     AND p.provider_market_id=m.provider_market_id
    WHERE e.sport_id='sr:sport:1'
      AND e.event_status IN ('not_started','scheduled')
      AND e.scheduled_at > now()
      AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE
      AND NULLIF(e.provider_payload->>'replacedBy','') IS NULL
      AND m.provider_market_id IN ('sr:market:60','sr:market:66','sr:market:68')
      AND m.is_active=TRUE
      AND m.is_live=FALSE
      AND m.provider_payload->>'live'='false'
      AND m.snapshot_at >= now() - INTERVAL '3 hours'
      AND COALESCE(m.provider_payload->>'specifiers','')=''
      AND p.is_active=TRUE
      AND COALESCE(p.provider_payload->>'removed','false')<>'true'
      AND p.received_at >= now() - INTERVAL '3 hours'
      AND p.odds_decimal > 1
      AND UPPER(p.outcome_type) IN (
        'HOME','DRAW','AWAY','HOME_HANDICAP','AWAY_HANDICAP','OVER','UNDER'
      )
      AND (
        (m.provider_market_id='sr:market:60' AND p.line_value IS NULL)
        OR (m.provider_market_id IN ('sr:market:66','sr:market:68') AND
            p.line_value IS NOT NULL AND p.line_value ~ '^[+-]?[0-9]+(\.[0-9]+)?$')
      )
    GROUP BY
      m.provider_market_id,m.market_name,
      COALESCE(m.provider_payload->>'specifiers',''),
      m.provider_event_id,m.provider_market_key,p.provider_book_id,
      CASE
        WHEN m.provider_market_id='sr:market:60' THEN NULL
        WHEN m.provider_market_id='sr:market:66' THEN ABS(p.line_value::numeric)
        ELSE p.line_value::numeric
      END,
      m.snapshot_at
    HAVING
      (m.provider_market_id='sr:market:60' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['HOME','DRAW','AWAY']::text[])
      OR
      (m.provider_market_id='sr:market:66' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['HOME_HANDICAP','AWAY_HANDICAP']::text[])
      OR
      (m.provider_market_id='sr:market:68' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['OVER','UNDER']::text[])
  ),
  best_observation AS (
    SELECT DISTINCT ON (provider_market_id)
      provider_market_id,provider_market_name,specifiers,
      provider_event_id,provider_book_id,line_value,snapshot_at,outcome_types
    FROM observed_groups
    ORDER BY provider_market_id,snapshot_at DESC,provider_event_id,provider_book_id
  )
  UPDATE sportsbook_v2_provider_market_mappings mapping
  SET mapping_status='VERIFIED',
      enabled=TRUE,
      mapping_version=2,
      provider_definition=mapping.provider_definition || jsonb_build_object(
        'verification_source','observed_production_prematch_odds',
        'observed_provider_event_id',observation.provider_event_id,
        'observed_book_id',observation.provider_book_id,
        'observed_line_value',observation.line_value,
        'observed_outcome_types',to_jsonb(observation.outcome_types),
        'observed_snapshot_at',observation.snapshot_at,
        'verified_at',now()
      ),
      updated_at=now()
  FROM best_observation observation
  WHERE mapping.provider_product='oddscomparison-prematch-v2'
    AND mapping.sport_id='sr:sport:1'
    AND mapping.period_code='HT'
    AND mapping.provider_market_id=observation.provider_market_id
    AND mapping.provider_market_name=observation.provider_market_name
    AND mapping.market_code=CASE observation.provider_market_id
      WHEN 'sr:market:60' THEN 'SOCCER_1X2_3WAY'
      WHEN 'sr:market:66' THEN 'SOCCER_ASIAN_HANDICAP_2WAY'
      WHEN 'sr:market:68' THEN 'SOCCER_TOTALS_2WAY'
    END
    AND mapping.mapping_status='PENDING'
    AND mapping.enabled=FALSE
    AND EXISTS (
      SELECT 1 FROM sportsbook_v2_market_catalog catalog
      WHERE catalog.market_code=mapping.market_code
        AND catalog.sport_id='sr:sport:1'
        AND catalog.settlement_rule=mapping.market_code
        AND catalog.enabled=TRUE
    )
    AND COALESCE(mapping.provider_definition->>'specifiers','')=observation.specifiers
    AND mapping.outcomes=CASE observation.provider_market_id
      WHEN 'sr:market:60' THEN '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb
      WHEN 'sr:market:66' THEN '{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb
      WHEN 'sr:market:68' THEN '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb
    END;

  GET DIAGNOSTICS activated_count = ROW_COUNT;
  RETURN activated_count;
END;
$$;

-- Apply immediately to already persisted production observations, if any.
SELECT public.activate_observed_soccer_ht_mappings();

COMMIT;
)
      )
    GROUP BY
      m.provider_market_id,m.market_name,
      COALESCE(m.provider_payload->>'specifiers',''),
      m.provider_event_id,m.provider_market_key,p.provider_book_id,
      CASE
        WHEN m.provider_market_id='sr:market:60' THEN NULL
        WHEN m.provider_market_id='sr:market:66' THEN ABS(p.line_value::numeric)
        ELSE p.line_value::numeric
      END,
      m.snapshot_at
    HAVING
      (m.provider_market_id='sr:market:60' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['HOME','DRAW','AWAY']::text[])
      OR
      (m.provider_market_id='sr:market:66' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['HOME_HANDICAP','AWAY_HANDICAP']::text[])
      OR
      (m.provider_market_id='sr:market:68' AND
        ARRAY_AGG(DISTINCT UPPER(p.outcome_type)) @> ARRAY['OVER','UNDER']::text[])
  ),
  best_observation AS (
    SELECT DISTINCT ON (provider_market_id)
      provider_market_id,provider_market_name,specifiers,
      provider_event_id,provider_book_id,line_value,snapshot_at,outcome_types
    FROM observed_groups
    ORDER BY provider_market_id,snapshot_at DESC,provider_event_id,provider_book_id
  )
  UPDATE sportsbook_v2_provider_market_mappings mapping
  SET mapping_status='VERIFIED',
      enabled=TRUE,
      mapping_version=2,
      provider_definition=mapping.provider_definition || jsonb_build_object(
        'verification_source','observed_production_prematch_odds',
        'observed_provider_event_id',observation.provider_event_id,
        'observed_book_id',observation.provider_book_id,
        'observed_line_value',observation.line_value,
        'observed_outcome_types',to_jsonb(observation.outcome_types),
        'observed_snapshot_at',observation.snapshot_at,
        'verified_at',now()
      ),
      updated_at=now()
  FROM best_observation observation
  WHERE mapping.provider_product='oddscomparison-prematch-v2'
    AND mapping.sport_id='sr:sport:1'
    AND mapping.period_code='HT'
    AND mapping.provider_market_id=observation.provider_market_id
    AND mapping.provider_market_name=observation.provider_market_name
    AND mapping.market_code=CASE observation.provider_market_id
      WHEN 'sr:market:60' THEN 'SOCCER_1X2_3WAY'
      WHEN 'sr:market:66' THEN 'SOCCER_ASIAN_HANDICAP_2WAY'
      WHEN 'sr:market:68' THEN 'SOCCER_TOTALS_2WAY'
    END
    AND mapping.mapping_status='PENDING'
    AND mapping.enabled=FALSE
    AND EXISTS (
      SELECT 1 FROM sportsbook_v2_market_catalog catalog
      WHERE catalog.market_code=mapping.market_code
        AND catalog.sport_id='sr:sport:1'
        AND catalog.settlement_rule=mapping.market_code
        AND catalog.enabled=TRUE
    )
    AND COALESCE(mapping.provider_definition->>'specifiers','')=observation.specifiers
    AND mapping.outcomes=CASE observation.provider_market_id
      WHEN 'sr:market:60' THEN '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb
      WHEN 'sr:market:66' THEN '{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb
      WHEN 'sr:market:68' THEN '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb
    END;

  GET DIAGNOSTICS activated_count = ROW_COUNT;
  RETURN activated_count;
END;
$$;

-- Apply immediately to already persisted production observations, if any.
SELECT public.activate_observed_soccer_ht_mappings();

COMMIT;
