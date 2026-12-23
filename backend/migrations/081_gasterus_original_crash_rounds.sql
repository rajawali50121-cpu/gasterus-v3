BEGIN;

CREATE TABLE IF NOT EXISTS casino_original_crash_rounds (
  id UUID PRIMARY KEY,
  member_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  request_id UUID NOT NULL,
  game_code TEXT NOT NULL CHECK (game_code = 'GASTERUS_ORIGINAL_CRASH_01'),
  mode TEXT NOT NULL CHECK (mode = 'DEMO'),
  bet BIGINT NOT NULL CHECK (bet BETWEEN 1 AND 10000),
  target_multiplier_bp INTEGER NOT NULL CHECK (target_multiplier_bp BETWEEN 101 AND 100000),
  payout BIGINT NOT NULL CHECK (payout >= 0),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (member_id, request_id)
);

CREATE INDEX IF NOT EXISTS casino_original_crash_rounds_member_created_idx
  ON casino_original_crash_rounds(member_id, created_at DESC);

ALTER TABLE casino_original_crash_rounds ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION prevent_casino_original_crash_round_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $gasterus$
BEGIN
  RAISE EXCEPTION 'casino original crash rounds are append-only';
END;
$gasterus$;

DROP TRIGGER IF EXISTS casino_original_crash_round_no_update_delete ON casino_original_crash_rounds;
CREATE TRIGGER casino_original_crash_round_no_update_delete
  BEFORE UPDATE OR DELETE ON casino_original_crash_rounds
  FOR EACH ROW EXECUTE FUNCTION prevent_casino_original_crash_round_mutation();

DROP TRIGGER IF EXISTS casino_original_crash_round_no_truncate ON casino_original_crash_rounds;
CREATE TRIGGER casino_original_crash_round_no_truncate
  BEFORE TRUNCATE ON casino_original_crash_rounds
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_casino_original_crash_round_mutation();

COMMIT;
