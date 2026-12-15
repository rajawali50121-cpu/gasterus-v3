BEGIN;

-- Keep the settlement-compatible ticket ledger, while explicitly identifying
-- GASTERUS-owned market and selection records. No Sportradar price FK is used.
ALTER TABLE sportsbook_v2_ticket_legs
  DROP CONSTRAINT IF EXISTS sportsbook_v2_ticket_legs_market_fk,
  ADD COLUMN IF NOT EXISTS internal_market_id UUID
    REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS internal_selection_id UUID
    REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS pricing_source TEXT NOT NULL DEFAULT 'legacy-provider'
    CHECK (pricing_source IN ('legacy-provider','gasterus-internal'));

ALTER TABLE sportsbook_v2_ticket_legs
  ADD CONSTRAINT sportsbook_v2_ticket_legs_internal_identity_ck
  CHECK (
    (pricing_source='legacy-provider' AND internal_market_id IS NULL AND internal_selection_id IS NULL)
    OR
    (pricing_source='gasterus-internal' AND internal_market_id IS NOT NULL AND internal_selection_id IS NOT NULL)
  );

ALTER TABLE sportsbook_internal_markets
  ADD COLUMN IF NOT EXISTS odds_expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '5 minutes');

ALTER TABLE sportsbook_internal_selections
  ADD COLUMN IF NOT EXISTS line_value NUMERIC(10,4);

-- NULL line is a real identity for 1X2; ordinary UNIQUE permits duplicate NULLs.
ALTER TABLE sportsbook_internal_markets
  DROP CONSTRAINT IF EXISTS sportsbook_internal_markets_provider_event_id_market_code_period_code_line_value_key;
CREATE UNIQUE INDEX IF NOT EXISTS sportsbook_internal_markets_identity_uq
  ON sportsbook_internal_markets(provider_event_id,market_code,period_code,COALESCE(line_value,-999999.0000));

CREATE INDEX IF NOT EXISTS sportsbook_v2_ticket_legs_internal_market_idx
  ON sportsbook_v2_ticket_legs(internal_market_id,internal_selection_id)
  WHERE pricing_source='gasterus-internal';

COMMIT;
