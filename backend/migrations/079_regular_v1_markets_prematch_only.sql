BEGIN;

-- Odds Comparison Regular v1 is a pre-match product. Older normalization
-- inferred live=true from event status/start-time uncertainty, which caused
-- these markets to be excluded from pre-match baseline selection.
UPDATE public.sportsbook_v2_markets
SET is_live = FALSE,
    provider_payload = jsonb_set(
      COALESCE(provider_payload, '{}'::jsonb),
      '{live}',
      'false'::jsonb,
      TRUE
    )
WHERE provider_market_key LIKE 'regular-v1:%'
  AND provider_payload->>'providerProduct' = 'oddscomparison-regular-v1'
  AND (
    is_live IS DISTINCT FROM FALSE
    OR provider_payload->>'live' IS DISTINCT FROM 'false'
  );

COMMIT;
