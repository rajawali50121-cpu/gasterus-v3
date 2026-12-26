-- Pin the object lookup path for quota-ledger trigger functions.
-- These functions are invoker-context guards and do not change quota rows
-- or ledger behavior; this only removes role-controlled search_path resolution.

BEGIN;

ALTER FUNCTION public.prevent_sportradar_quota_bootstrap_mutation()
  SET search_path = pg_catalog, public, pg_temp;

ALTER FUNCTION public.prevent_sportradar_quota_reservation_truncate()
  SET search_path = pg_catalog, public, pg_temp;

ALTER FUNCTION public.protect_sportradar_quota_reservation_core()
  SET search_path = pg_catalog, public, pg_temp;

COMMIT;
