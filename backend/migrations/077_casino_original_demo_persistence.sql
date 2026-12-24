BEGIN;

CREATE TABLE public.casino_original_demo_rounds (
  round_id UUID PRIMARY KEY,
  member_id UUID NOT NULL,
  game_code TEXT NOT NULL CHECK (game_code IN (
    'GASTERUS_FORTUNE',
    'GASTERUS_PLINKO',
    'GASTERUS_FISHING',
    'GASTERUS_CRASH',
    'GASTERUS_BACCARAT',
    'GASTERUS_ROULETTE'
  )),
  mode TEXT NOT NULL DEFAULT 'DEMO',
  currency TEXT NOT NULL DEFAULT 'DEMO_CREDIT' CHECK (currency = 'DEMO_CREDIT'),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 16 AND 128),
  bet_credits BIGINT NOT NULL CHECK (bet_credits BETWEEN 20 AND 100000),
  stake_credits BIGINT NOT NULL CHECK (stake_credits >= 0 AND stake_credits <= bet_credits),
  payout_credits BIGINT NOT NULL CHECK (payout_credits >= 0),
  input_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_payload JSONB NOT NULL,
  rng_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_demo_mode CHECK (mode = 'DEMO'),
  CONSTRAINT uq_casino_original_demo_round_member_idempotency
    UNIQUE (member_id, idempotency_key)
);

CREATE INDEX idx_casino_original_demo_rounds_member_created
  ON public.casino_original_demo_rounds (member_id, created_at DESC);

CREATE TABLE public.casino_original_demo_free_spins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id UUID NOT NULL,
  source_round_id UUID NOT NULL
    REFERENCES public.casino_original_demo_rounds(round_id) ON DELETE RESTRICT,
  bet_credits BIGINT NOT NULL CHECK (bet_credits > 0),
  granted_spins INTEGER NOT NULL CHECK (granted_spins BETWEEN 1 AND 5),
  remaining_spins INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '7 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_remaining_spins
    CHECK (remaining_spins >= 0 AND remaining_spins <= granted_spins),
  CONSTRAINT uq_casino_original_demo_free_spins_source_round UNIQUE (source_round_id)
);

COMMENT ON COLUMN public.casino_original_demo_free_spins.expires_at IS
  'Demo free-spin grants expire seven days after issuance.';

CREATE INDEX idx_casino_original_demo_free_spins_member_active
  ON public.casino_original_demo_free_spins (member_id, expires_at ASC NULLS LAST, id ASC)
  WHERE remaining_spins > 0;

CREATE OR REPLACE FUNCTION public.reject_casino_original_demo_round_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'casino original demo round history is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_casino_original_demo_rounds_immutable
BEFORE UPDATE OR DELETE ON public.casino_original_demo_rounds
FOR EACH ROW
EXECUTE FUNCTION public.reject_casino_original_demo_round_mutation();

CREATE TRIGGER trg_casino_original_demo_rounds_no_truncate
BEFORE TRUNCATE ON public.casino_original_demo_rounds
FOR EACH STATEMENT
EXECUTE FUNCTION public.reject_casino_original_demo_round_mutation();

CREATE OR REPLACE FUNCTION public.validate_casino_original_demo_free_spin_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  source_round RECORD;
BEGIN
  SELECT member_id, game_code, bet_credits, result_payload
    INTO source_round
    FROM public.casino_original_demo_rounds
   WHERE round_id = NEW.source_round_id;

  IF NOT FOUND
     OR source_round.member_id IS DISTINCT FROM NEW.member_id
     OR source_round.game_code <> 'GASTERUS_FORTUNE'
     OR source_round.bet_credits <> NEW.bet_credits
     OR COALESCE((source_round.result_payload->>'freeSpinsAwarded')::integer, 0) <> NEW.granted_spins
     OR NEW.remaining_spins <> NEW.granted_spins THEN
    RAISE EXCEPTION 'free-spin grant must match an immutable slot-round award'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$fn$;

CREATE TRIGGER trg_casino_original_demo_free_spins_insert_guard
BEFORE INSERT ON public.casino_original_demo_free_spins
FOR EACH ROW
EXECUTE FUNCTION public.validate_casino_original_demo_free_spin_insert();

CREATE OR REPLACE FUNCTION public.guard_casino_original_demo_free_spin_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'casino original demo free-spin grants cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.source_round_id IS DISTINCT FROM OLD.source_round_id
     OR NEW.bet_credits IS DISTINCT FROM OLD.bet_credits
     OR NEW.granted_spins IS DISTINCT FROM OLD.granted_spins
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.remaining_spins <> OLD.remaining_spins - 1 THEN
    RAISE EXCEPTION 'free-spin grants are immutable except for one-spin consumption'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_casino_original_demo_free_spins_guard
BEFORE UPDATE OR DELETE ON public.casino_original_demo_free_spins
FOR EACH ROW
EXECUTE FUNCTION public.guard_casino_original_demo_free_spin_update();

CREATE TRIGGER trg_casino_original_demo_free_spins_no_truncate
BEFORE TRUNCATE ON public.casino_original_demo_free_spins
FOR EACH STATEMENT
EXECUTE FUNCTION public.reject_casino_original_demo_round_mutation();

REVOKE ALL ON public.casino_original_demo_rounds, public.casino_original_demo_free_spins FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.reject_casino_original_demo_round_mutation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guard_casino_original_demo_free_spin_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.validate_casino_original_demo_free_spin_insert() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.casino_original_demo_rounds, public.casino_original_demo_free_spins FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.casino_original_demo_rounds, public.casino_original_demo_free_spins FROM authenticated';
  END IF;
END;
$$;

COMMIT;
