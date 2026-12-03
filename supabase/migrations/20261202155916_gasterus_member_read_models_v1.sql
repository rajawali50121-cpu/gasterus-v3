CREATE TABLE IF NOT EXISTS public.member_betting_history (
  source_type TEXT NOT NULL CHECK (source_type IN ('SPORTSBOOK_V2','LEGACY_BET_ORDER')),
  source_id TEXT NOT NULL,
  member_id UUID NOT NULL,
  ticket_reference TEXT NOT NULL,
  stake_amount BIGINT NOT NULL CHECK (stake_amount >= 0),
  total_odds NUMERIC(18,6),
  potential_payout BIGINT NOT NULL DEFAULT 0 CHECK (potential_payout >= 0),
  actual_payout BIGINT NOT NULL DEFAULT 0 CHECK (actual_payout >= 0),
  status TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  review_required BOOLEAN NOT NULL DEFAULT FALSE,
  legs JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(legs) = 'array'),
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_type, source_id),
  UNIQUE (member_id, source_type, ticket_reference)
);
CREATE INDEX IF NOT EXISTS member_betting_history_member_time_idx
  ON public.member_betting_history(member_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS member_betting_history_status_time_idx
  ON public.member_betting_history(status, accepted_at DESC);

CREATE TABLE IF NOT EXISTS public.member_payout_history (
  ledger_transaction_id UUID PRIMARY KEY,
  member_id UUID NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('SPORTSBOOK_SETTLEMENT','SPORTSBOOK_MANUAL_REFUND','LEGACY_BET_PAYOUT')),
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  ticket_reference TEXT,
  transaction_type TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'IDR' CHECK (currency ~ '^[A-Z]{3}$'),
  balance_before BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS member_payout_history_member_time_idx
  ON public.member_payout_history(member_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS member_payout_history_ticket_idx
  ON public.member_payout_history(reference_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.member_transaction_history (
  ledger_transaction_id UUID PRIMARY KEY,
  member_id UUID NOT NULL,
  transaction_type TEXT NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  member_amount_signed BIGINT NOT NULL CHECK (member_amount_signed <> 0),
  balance_before BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'IDR' CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_at TIMESTAMPTZ NOT NULL,
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (balance_after = balance_before + member_amount_signed)
);
CREATE INDEX IF NOT EXISTS member_transaction_history_member_time_idx
  ON public.member_transaction_history(member_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS member_transaction_history_reference_idx
  ON public.member_transaction_history(reference_type, reference_id);

CREATE TABLE IF NOT EXISTS public.member_wallet_request_history (
  wallet_request_id UUID PRIMARY KEY,
  member_id UUID NOT NULL,
  request_type TEXT NOT NULL CHECK (request_type IN ('DEPOSIT','WITHDRAW')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'IDR' CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL,
  funds_state TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  reviewed_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  reversed_at TIMESTAMPTZ,
  provider_code TEXT,
  events JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(events) = 'array'),
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS member_wallet_request_history_member_time_idx
  ON public.member_wallet_request_history(member_id, created_at DESC);

ALTER TABLE public.member_betting_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_payout_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_transaction_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_wallet_request_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.member_betting_history,
  public.member_payout_history,
  public.member_transaction_history,
  public.member_wallet_request_history
FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.member_betting_history,
  public.member_payout_history,
  public.member_transaction_history,
  public.member_wallet_request_history
TO service_role;
