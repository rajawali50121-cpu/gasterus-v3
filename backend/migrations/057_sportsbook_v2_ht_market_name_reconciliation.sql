BEGIN;

-- The OC API's market.name is a provider label, not the stable market identity.
-- The documented label examples include aliases such as "1x2_half_time".
-- Reconcile the pending HT candidate to the exact label observed for its
-- canonical market ID, then let the original strict function verify complete
-- outcomes from one event/book/line before enabling any mapping.
ALTER FUNCTION public.activate_observed_soccer_ht_mappings()
  RENAME TO activate_observed_soccer_ht_mappings_strict_v1;

CREATE OR REPLACE FUNCTION public.activate_observed_soccer_ht_mappings()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE sportsbook_v2_provider_market_mappings mapping
  SET provider_market_name = observed.market_name,
      updated_at = now()
  FROM (
    SELECT DISTINCT ON (m.provider_market_id)
      m.provider_market_id,
      m.market_name
    FROM sportsbook_v2_markets m
    JOIN sportsbook_v2_events e
      ON e.provider_event_id = m.provider_event_id
    WHERE e.sport_id = 'sr:sport:1'
      AND e.event_status IN ('not_started','scheduled')
      AND e.scheduled_at > now()
      AND COALESCE((e.provider_payload->>'startTimeConfirmed')::boolean,FALSE)=TRUE
      AND NULLIF(e.provider_payload->>'replacedBy','') IS NULL
      AND m.provider_market_id IN ('sr:market:60','sr:market:66','sr:market:68')
      AND m.is_active = TRUE
      AND m.is_live = FALSE
      AND COALESCE(m.provider_payload->>'live','false') = 'false'
      AND COALESCE(m.provider_payload->>'specifiers','') = ''
      AND NULLIF(BTRIM(m.market_name),'') IS NOT NULL
    ORDER BY m.provider_market_id,m.snapshot_at DESC,m.market_name
  ) observed
  WHERE mapping.provider_product='oddscomparison-prematch-v2'
    AND mapping.sport_id='sr:sport:1'
    AND mapping.period_code='HT'
    AND mapping.provider_market_id=observed.provider_market_id
    AND mapping.mapping_status='PENDING'
    AND mapping.enabled=FALSE
    AND NOT EXISTS (
      SELECT 1
      FROM sportsbook_v2_provider_market_mappings existing
      WHERE existing.provider_product=mapping.provider_product
        AND existing.sport_id=mapping.sport_id
        AND existing.provider_market_id=mapping.provider_market_id
        AND existing.period_code=mapping.period_code
        AND existing.provider_market_name=observed.market_name
        AND existing.ctid<>mapping.ctid
    )
    AND mapping.market_code=CASE observed.provider_market_id
      WHEN 'sr:market:60' THEN 'SOCCER_1X2_3WAY'
      WHEN 'sr:market:66' THEN 'SOCCER_ASIAN_HANDICAP_2WAY'
      WHEN 'sr:market:68' THEN 'SOCCER_TOTALS_2WAY'
    END;

  RETURN public.activate_observed_soccer_ht_mappings_strict_v1();
END;
$$;

-- Re-evaluate existing observations without bypassing the strict outcome checks.
SELECT public.activate_observed_soccer_ht_mappings();

COMMIT;
