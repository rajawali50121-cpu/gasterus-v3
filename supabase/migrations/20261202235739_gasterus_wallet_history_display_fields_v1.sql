ALTER TABLE public.member_wallet_request_history
  ADD COLUMN IF NOT EXISTS note TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS reference_number TEXT,
  ADD COLUMN IF NOT EXISTS payment_method JSONB,
  ADD COLUMN IF NOT EXISTS payout_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS provider_reference TEXT,
  ADD COLUMN IF NOT EXISTS provider_status TEXT,
  ADD COLUMN IF NOT EXISTS held_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payout_processed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='member_wallet_history_payment_method_object_check'
      AND conrelid='public.member_wallet_request_history'::regclass
  ) THEN
    ALTER TABLE public.member_wallet_request_history
      ADD CONSTRAINT member_wallet_history_payment_method_object_check
      CHECK (payment_method IS NULL OR jsonb_typeof(payment_method)='object');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='member_wallet_history_payout_snapshot_object_check'
      AND conrelid='public.member_wallet_request_history'::regclass
  ) THEN
    ALTER TABLE public.member_wallet_request_history
      ADD CONSTRAINT member_wallet_history_payout_snapshot_object_check
      CHECK (payout_snapshot IS NULL OR jsonb_typeof(payout_snapshot)='object');
  END IF;
END
$$;
