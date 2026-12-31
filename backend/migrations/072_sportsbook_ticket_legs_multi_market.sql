BEGIN;

ALTER TABLE sportsbook_v2_ticket_legs
  DROP CONSTRAINT IF EXISTS sportsbook_v2_ticket_legs_ticket_id_provider_event_id_key;

ALTER TABLE sportsbook_v2_ticket_legs
  ADD CONSTRAINT sportsbook_v2_ticket_legs_unique_leg
  UNIQUE (ticket_id, provider_event_id, provider_market_key, provider_selection_key);

CREATE INDEX IF NOT EXISTS sportsbook_v2_ticket_legs_event_market_idx
  ON sportsbook_v2_ticket_legs (provider_event_id, provider_market_key);

COMMIT;
