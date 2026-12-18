BEGIN;

-- A settlement can be reversed without mutating its original ledger transactions.
-- Every reversal is a new, balanced, append-only contra-entry transaction.
CREATE TABLE IF NOT EXISTS sportsbook_internal_exposure_reinstatements (
  id UUID PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES sportsbook_v2_tickets(id) ON DELETE RESTRICT,
  ticket_leg_id UUID NOT NULL REFERENCES sportsbook_v2_ticket_legs(id) ON DELETE RESTRICT,
  settlement_revision_id UUID NOT NULL REFERENCES sportsbook_v2_settlement_revisions(id) ON DELETE RESTRICT,
  market_id UUID NOT NULL REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  selection_id UUID NOT NULL REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  stake_restored BIGINT NOT NULL CHECK (stake_restored > 0),
  liability_restored BIGINT NOT NULL CHECK (liability_restored >= 0),
  actor_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(settlement_revision_id,ticket_leg_id)
);

CREATE INDEX IF NOT EXISTS sportsbook_internal_exposure_reinstatements_ticket_idx
  ON sportsbook_internal_exposure_reinstatements(ticket_id,created_at DESC);

-- A ticket may be settled, reversed, and settled again. Preserve each release
-- as a distinct cycle instead of permanently locking one release per leg.
ALTER TABLE sportsbook_internal_exposure_movements
  ADD COLUMN IF NOT EXISTS release_cycle INTEGER NOT NULL DEFAULT 1
  CHECK (release_cycle > 0);

ALTER TABLE sportsbook_internal_exposure_movements
  DROP CONSTRAINT IF EXISTS sportsbook_internal_exposure_movements_ticket_leg_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS sportsbook_internal_exposure_movements_leg_cycle_uq
  ON sportsbook_internal_exposure_movements(ticket_leg_id,release_cycle);

COMMIT;
