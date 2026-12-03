BEGIN;

-- Persist the exact outcome line and period accepted by GASTERUS so settlement
-- never has to infer a handicap/total from a mutable provider market snapshot.
ALTER TABLE sportsbook_v2_ticket_legs
  ADD COLUMN IF NOT EXISTS line_value TEXT,
  ADD COLUMN IF NOT EXISTS period_code TEXT;

-- Quarter-line settlement can produce half wins and half losses. PUSH is also a
-- ticket-level result when combined parlay legs return exactly the original stake.
ALTER TABLE sportsbook_v2_ticket_legs
  DROP CONSTRAINT IF EXISTS sportsbook_v2_ticket_legs_result_status_check;
ALTER TABLE sportsbook_v2_ticket_legs
  ADD CONSTRAINT sportsbook_v2_ticket_legs_result_status_check
  CHECK (result_status IN ('PENDING','WON','LOST','VOID','PUSH','HALF_WON','HALF_LOST'));

ALTER TABLE sportsbook_v2_tickets
  DROP CONSTRAINT IF EXISTS sportsbook_v2_tickets_status_check;
ALTER TABLE sportsbook_v2_tickets
  ADD CONSTRAINT sportsbook_v2_tickets_status_check
  CHECK (status IN ('OPEN','WON','LOST','VOID','PUSH','CANCELLED'));

ALTER TABLE sportsbook_v2_settlement_revisions
  DROP CONSTRAINT IF EXISTS sportsbook_v2_settlement_revisions_new_status_check;
ALTER TABLE sportsbook_v2_settlement_revisions
  ADD CONSTRAINT sportsbook_v2_settlement_revisions_new_status_check
  CHECK (new_status IN ('OPEN','WON','LOST','VOID','PUSH','CANCELLED'));

COMMIT;
