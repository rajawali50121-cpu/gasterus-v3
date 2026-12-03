BEGIN;

-- Legacy result projections were previously verified using total-match scores.
-- FT 1X2 must use regulation-time scores only; force a fresh provider result
-- or manual review before any legacy projection can be used for settlement.
UPDATE sportsbook_v2_event_results
SET verified = FALSE,
    received_at = now(),
    provider_payload = COALESCE(provider_payload, '{}'::jsonb) ||
      jsonb_build_object(
        'soccer_v4',
        COALESCE(provider_payload->'soccer_v4', '{}'::jsonb) ||
          jsonb_build_object(
            'score_period_review_required', TRUE,
            'review_required', (
              COALESCE(provider_payload->'soccer_v4'->>'review_required', 'false') = 'true'
              OR COALESCE(provider_payload->'soccer_v4'->>'decided_by_fed', 'false') = 'true'
              OR COALESCE(provider_payload->'soccer_v4'->>'scout_abandoned', 'false') = 'true'
            ),
            'review_reason', CASE
              WHEN COALESCE(provider_payload->'soccer_v4'->>'decided_by_fed', 'false') = 'true' THEN 'result_decided_by_federation'
              WHEN COALESCE(provider_payload->'soccer_v4'->>'scout_abandoned', 'false') = 'true' THEN 'result_scout_abandoned'
              WHEN COALESCE(provider_payload->'soccer_v4'->>'review_required', 'false') = 'true'
                THEN COALESCE(provider_payload->'soccer_v4'->>'review_reason', 'provider_result_requires_manual_review')
              ELSE 'legacy_result_score_period_unverified'
            END
          )
      )
WHERE result_source = 'sportradar-soccer-v4'
  AND verified = TRUE
  AND (
    COALESCE(provider_payload->'soccer_v4'->>'score_period', '') <> 'NORMAL_TIME'
    OR COALESCE(provider_payload->'soccer_v4'->>'review_required', 'false') = 'true'
    OR COALESCE(provider_payload->'soccer_v4'->>'decided_by_fed', 'false') = 'true'
    OR COALESCE(provider_payload->'soccer_v4'->>'scout_abandoned', 'false') = 'true'
  );

COMMIT;
