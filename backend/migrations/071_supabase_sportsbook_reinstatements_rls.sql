DO $$
BEGIN
  IF current_setting('app.gasterus_database_provider', true) = 'supabase' THEN
    ALTER TABLE public.sportsbook_internal_exposure_reinstatements
      ENABLE ROW LEVEL SECURITY;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'sportsbook_internal_exposure_reinstatements'
        AND policyname = 'sportsbook_internal_exposure_reinstatements_service_role'
    ) THEN
      CREATE POLICY sportsbook_internal_exposure_reinstatements_service_role
        ON public.sportsbook_internal_exposure_reinstatements
        FOR ALL
        TO service_role
        USING (true)
        WITH CHECK (true);
    END IF;
  END IF;
END
$$;
