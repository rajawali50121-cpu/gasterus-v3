-- Row-level UPDATE/DELETE guards already exist in 007_money_integrity.sql.
-- TRUNCATE bypasses row triggers, so protect the ledger at statement level too.
DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON public.ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON public.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_ledger_mutation();

DROP TRIGGER IF EXISTS ledger_transactions_no_truncate ON public.ledger_transactions;
CREATE TRIGGER ledger_transactions_no_truncate
  BEFORE TRUNCATE ON public.ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_ledger_mutation();

-- The application ledger path requires INSERT/SELECT only. Revoke destructive
-- privileges even from service_role; keep the row and statement triggers as
-- defense in depth if privileges are accidentally re-granted later.
REVOKE UPDATE, DELETE, TRUNCATE
  ON TABLE public.ledger_entries, public.ledger_transactions
  FROM PUBLIC;

DO $ledger_append_only$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format(
        'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.ledger_entries, public.ledger_transactions FROM %I',
        role_name
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role')
     AND (
       has_table_privilege('service_role','public.ledger_entries','UPDATE') OR
       has_table_privilege('service_role','public.ledger_entries','DELETE') OR
       has_table_privilege('service_role','public.ledger_entries','TRUNCATE') OR
       has_table_privilege('service_role','public.ledger_transactions','UPDATE') OR
       has_table_privilege('service_role','public.ledger_transactions','DELETE') OR
       has_table_privilege('service_role','public.ledger_transactions','TRUNCATE')
     ) THEN
    RAISE EXCEPTION 'LEDGER_APPEND_ONLY_PRIVILEGE_GUARD_FAILED';
  END IF;
END
$ledger_append_only$;
