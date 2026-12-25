-- PostgreSQL is authoritative for Sportradar request reservations.
-- The bootstrap is a verified 30-day usage snapshot from the provider portal.
-- Baseline usage is conservatively retained until captured_at + 30 days; after
-- that point every call represented by the snapshot is outside the rolling window.

CREATE TABLE public.sportradar_quota_accounts (
  account_key TEXT PRIMARY KEY CHECK (length(account_key) BETWEEN 3 AND 160),
  provider_product TEXT NOT NULL CHECK (provider_product IN ('SOCCER_V4','REGULAR_V1')),
  budget_scope TEXT NOT NULL CHECK (budget_scope IN ('PROVIDER','MANAGED','WORKER')),
  quota_limit BIGINT NOT NULL CHECK (quota_limit > 0),
  safety_floor BIGINT NOT NULL DEFAULT 0 CHECK (safety_floor >= 0 AND safety_floor <= quota_limit),
  is_bootstrapped BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.sportradar_quota_bootstraps (
  id UUID PRIMARY KEY,
  account_key TEXT NOT NULL REFERENCES public.sportradar_quota_accounts(account_key) ON DELETE RESTRICT,
  baseline_calls BIGINT NOT NULL CHECK (baseline_calls >= 0),
  captured_at TIMESTAMPTZ NOT NULL,
  evidence_note TEXT NOT NULL CHECK (length(btrim(evidence_note)) BETWEEN 8 AND 1000),
  created_by TEXT NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sportradar_quota_bootstraps_account_once UNIQUE (account_key)
);

CREATE INDEX sportradar_quota_bootstraps_captured_idx
  ON public.sportradar_quota_bootstraps(account_key, captured_at DESC);

CREATE TABLE public.sportradar_quota_reservations (
  id UUID PRIMARY KEY,
  account_key TEXT NOT NULL REFERENCES public.sportradar_quota_accounts(account_key) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  purpose TEXT NOT NULL CHECK (purpose IN (
    'critical_live_settlement','routine','bulk','schedule_sync','historical_bulk'
  )),
  calls_reserved BIGINT NOT NULL CHECK (calls_reserved > 0),
  status TEXT NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED','COMPLETED','HTTP_FAILED')),
  http_status INTEGER CHECK (http_status BETWEEN 100 AND 599),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT sportradar_quota_reservations_idempotency
    UNIQUE (account_key, idempotency_key)
);

CREATE INDEX sportradar_quota_reservations_rolling_idx
  ON public.sportradar_quota_reservations(account_key, created_at);

CREATE OR REPLACE FUNCTION public.prevent_sportradar_quota_bootstrap_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'SPORTRADAR_QUOTA_BOOTSTRAP_APPEND_ONLY'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS sportradar_quota_bootstraps_immutable
  ON public.sportradar_quota_bootstraps;
CREATE TRIGGER sportradar_quota_bootstraps_immutable
  BEFORE UPDATE OR DELETE ON public.sportradar_quota_bootstraps
  FOR EACH ROW EXECUTE FUNCTION public.prevent_sportradar_quota_bootstrap_mutation();

DROP TRIGGER IF EXISTS sportradar_quota_bootstraps_no_truncate
  ON public.sportradar_quota_bootstraps;
CREATE TRIGGER sportradar_quota_bootstraps_no_truncate
  BEFORE TRUNCATE ON public.sportradar_quota_bootstraps
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_sportradar_quota_bootstrap_mutation();

CREATE OR REPLACE FUNCTION public.protect_sportradar_quota_reservation_core()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SPORTRADAR_QUOTA_RESERVATION_APPEND_ONLY'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.account_key IS DISTINCT FROM OLD.account_key
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.calls_reserved IS DISTINCT FROM OLD.calls_reserved
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'SPORTRADAR_QUOTA_RESERVATION_CORE_IMMUTABLE'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sportradar_quota_reservations_core_immutable
  ON public.sportradar_quota_reservations;
CREATE TRIGGER sportradar_quota_reservations_core_immutable
  BEFORE UPDATE OR DELETE ON public.sportradar_quota_reservations
  FOR EACH ROW EXECUTE FUNCTION public.protect_sportradar_quota_reservation_core();

CREATE OR REPLACE FUNCTION public.prevent_sportradar_quota_reservation_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'SPORTRADAR_QUOTA_RESERVATION_TRUNCATE_FORBIDDEN'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS sportradar_quota_reservations_no_truncate
  ON public.sportradar_quota_reservations;
CREATE TRIGGER sportradar_quota_reservations_no_truncate
  BEFORE TRUNCATE ON public.sportradar_quota_reservations
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_sportradar_quota_reservation_truncate();

REVOKE UPDATE, DELETE, TRUNCATE ON public.sportradar_quota_bootstraps FROM PUBLIC;
REVOKE DELETE, TRUNCATE ON public.sportradar_quota_reservations FROM PUBLIC;

DO $quota_privileges$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE UPDATE, DELETE, TRUNCATE ON public.sportradar_quota_bootstraps FROM %I',
        role_name
      );
      EXECUTE format(
        'REVOKE DELETE, TRUNCATE ON public.sportradar_quota_reservations FROM %I',
        role_name
      );
    END IF;
  END LOOP;
END
$quota_privileges$;
