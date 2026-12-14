-- Betnex serial_number is unique within a provider/game round, not globally.
-- Keep the provider in the uniqueness scope so callbacks from separate providers
-- cannot collide when identifiers overlap.
CREATE UNIQUE INDEX IF NOT EXISTS casino_callback_events_provider_round_serial_uq
  ON casino_callback_events(member_id, provider_code, game_uid, game_round, serial_number);

DROP INDEX IF EXISTS casino_callback_events_member_game_round_serial_uq;
