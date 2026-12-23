BEGIN;

CREATE TABLE IF NOT EXISTS casino_original_game_rounds (
  id UUID PRIMARY KEY,
  member_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  request_id UUID NOT NULL,
  game_code TEXT NOT NULL CHECK (game_code IN ('GASTERUS_ORIGINAL_SLOT_01')),
  mode TEXT NOT NULL CHECK (mode = 'DEMO'),
  bet_per_line BIGINT NOT NULL CHECK (bet_per_line BETWEEN 1 AND 10000),
  total_bet BIGINT NOT NULL CHECK (total_bet = bet_per_line * 20),
  payout BIGINT NOT NULL CHECK (payout >= 0),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (member_id, request_id)
);

CREATE INDEX IF NOT EXISTS casino_original_game_rounds_member_created_idx
  ON casino_original_game_rounds(member_id, created_at DESC);

CREATE INDEX IF NOT EXISTS casino_original_game_rounds_game_created_idx
  ON casino_original_game_rounds(game_code, created_at DESC);

ALTER TABLE casino_original_game_rounds ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION prevent_casino_original_round_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $gasterus$
BEGIN
  RAISE EXCEPTION 'casino original game rounds are append-only';
END;
$gasterus$;

DROP TRIGGER IF EXISTS casino_original_round_no_update_delete ON casino_original_game_rounds;
CREATE TRIGGER casino_original_round_no_update_delete
  BEFORE UPDATE OR DELETE ON casino_original_game_rounds
  FOR EACH ROW EXECUTE FUNCTION prevent_casino_original_round_mutation();

DROP TRIGGER IF EXISTS casino_original_round_no_truncate ON casino_original_game_rounds;
CREATE TRIGGER casino_original_round_no_truncate
  BEFORE TRUNCATE ON casino_original_game_rounds
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_casino_original_round_mutation();

COMMIT;
