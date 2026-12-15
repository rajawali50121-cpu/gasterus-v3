BEGIN;

-- Runtime columns required by the internal market authoring/read/acceptance
-- service. Ticket provenance is deliberately owned by migration 064.
ALTER TABLE sportsbook_internal_markets
  ADD COLUMN IF NOT EXISTS odds_expires_at TIMESTAMPTZ NOT NULL
    DEFAULT (now() + interval '5 minutes');

ALTER TABLE sportsbook_internal_selections
  ADD COLUMN IF NOT EXISTS line_value NUMERIC(10,4);

-- NULL line values represent one canonical 1X2 market identity.
ALTER TABLE sportsbook_internal_markets
  DROP CONSTRAINT IF EXISTS sportsbook_internal_markets_provider_event_id_market_code_period_code_line_value_key;

CREATE UNIQUE INDEX IF NOT EXISTS sportsbook_internal_markets_identity_uq
  ON sportsbook_internal_markets(
    provider_event_id, market_code, period_code,
    (COALESCE(line_value, -999999.0000))
  );

CREATE INDEX IF NOT EXISTS sportsbook_internal_markets_expiry_idx
  ON sportsbook_internal_markets(status, odds_expires_at)
  WHERE status = 'ACTIVE';

COMMIT;
