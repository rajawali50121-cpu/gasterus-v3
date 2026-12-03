ALTER TABLE public.member_betting_history
  ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='member_betting_history_details_object_check'
      AND conrelid='public.member_betting_history'::regclass
  ) THEN
    ALTER TABLE public.member_betting_history
      ADD CONSTRAINT member_betting_history_details_object_check
      CHECK (jsonb_typeof(details)='object');
  END IF;
END
$$;
