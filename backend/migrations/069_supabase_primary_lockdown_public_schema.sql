DO $$
BEGIN
  IF current_setting('app.gasterus_database_provider', true) = 'supabase' THEN
    -- GASTERUS uses Railway as the only application API. Supabase public schema
    -- is an operational database namespace, not a browser-facing PostgREST API.
    -- Remove current access for anon/authenticated/PUBLIC and prevent future
    -- postgres-owned objects from inheriting Supabase's permissive defaults.
    REVOKE ALL ON SCHEMA public FROM PUBLIC, anon, authenticated;
    GRANT USAGE ON SCHEMA public TO postgres, service_role;

    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres
      REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
  END IF;
END
$$;
