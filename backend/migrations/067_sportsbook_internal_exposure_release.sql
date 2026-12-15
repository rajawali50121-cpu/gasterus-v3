BEGIN;

-- Exactly one release record per accepted internal ticket leg. The release and
-- exposure decrement run in the same transaction as settlement/void + ledger.
CREATE TABLE IF NOT EXISTS sportsbook_internal_exposure_movements (
  id UUID PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES sportsbook_v2_tickets(id) ON DELETE RESTRICT,
  ticket_leg_id UUID NOT NULL UNIQUE REFERENCES sportsbook_v2_ticket_legs(id) ON DELETE RESTRICT,
  market_id UUID NOT NULL REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  selection_id UUID NOT NULL REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  stake_released BIGINT NOT NULL CHECK (stake_released > 0),
  liability_released BIGINT NOT NULL CHECK (liability_released >= 0),
  reason TEXT NOT NULL CHECK (reason IN ('SETTLEMENT','MANUAL_VOID')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sportsbook_internal_exposure_movements_ticket_idx
  ON sportsbook_internal_exposure_movements(ticket_id);

COMMIT;
