BEGIN;

-- Pin the trusted object lookup path for application-owned public functions.
-- Function bodies, trigger wiring and ledger rows are intentionally unchanged.
ALTER FUNCTION public.activate_observed_regular_v1_ht_mappings()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.enforce_ledger_transaction_balance()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.enqueue_supabase_member_history()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.enqueue_supabase_member_ledger_transaction()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.mask_account_number(text)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_audit_mutation()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_ledger_mutation()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_money_event_mutation()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_provider_event_mutation()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.verify_ledger_transaction_balance()
  SET search_path = pg_catalog, public, pg_temp;

COMMIT;
