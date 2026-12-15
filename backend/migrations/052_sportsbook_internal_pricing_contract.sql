BEGIN;

-- Complete the internal pricing schema consumed by internal-market-service.
ALTER TABLE sportsbook_internal_markets
  ADD COLUMN IF NOT EXISTS odds_expires_at TIMESTAMPTZ;

ALTER TABLE sportsbook_internal_selections
  ADD COLUMN IF NOT EXISTS line_value NUMERIC(10,4);

-- Internal ticket provenance is additive: legacy/provider tickets remain readable
-- and settle through their existing provider mapping contract.
ALTER TABLE sportsbook_v2_ticket_legs
  ADD COLUMN IF NOT EXISTS internal_market_id UUID
    REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS internal_selection_id UUID
    REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS pricing_source TEXT;

ALTER TABLE sportsbook_v2_ticket_legs
  ADD CONSTRAINT sportsbook_v2_ticket_legs_pricing_source_check
  CHECK (pricing_source IS NULL OR pricing_source IN ('gasterus-internal'))
  NOT VALID;

ALTER TABLE sportsbook_v2_ticket_legs
  VALIDATE CONSTRAINT sportsbook_v2_ticket_legs_pricing_source_check;

-- NULL line values represent the single canonical 1X2 market identity.
CREATE UNIQUE INDEX IF NOT EXISTS sportsbook_internal_markets_identity_uq
  ON sportsbook_internal_markets(
    provider_event_id, market_code, period_code,
    (COALESCE(line_value, -999999.0000))
  );

CREATE INDEX IF NOT EXISTS sportsbook_internal_markets_expiry_idx
  ON sportsbook_internal_markets(status, odds_expires_at)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS sportsbook_v2_ticket_legs_internal_market_idx
  ON sportsbook_v2_ticket_legs(internal_market_id)
  WHERE internal_market_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sportsbook_v2_ticket_legs_internal_selection_idx
  ON sportsbook_v2_ticket_legs(internal_selection_id)
  WHERE internal_selection_id IS NOT NULL;

COMMIT;
