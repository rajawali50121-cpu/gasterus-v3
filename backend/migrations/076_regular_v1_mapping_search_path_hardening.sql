BEGIN;

ALTER FUNCTION public.activate_observed_regular_v1_ft_mappings()
  SET search_path = pg_catalog, public;

COMMIT;
