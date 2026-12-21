-- Immutable pre-kickoff forecasts used for leakage-safe walk-forward evaluation.
CREATE TABLE IF NOT EXISTS public.sportsbook_internal_prediction_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_event_id text NOT NULL,
  model_version text NOT NULL,
  forecast_hash text NOT NULL CHECK (forecast_hash ~ '^[0-9a-f]{64}
  home_team_id text NOT NULL,
  away_team_id text NOT NULL,
  kickoff_at timestamptz NOT NULL,
  predicted_at timestamptz NOT NULL DEFAULT now(),
  expected_home_goals numeric(10,5) NOT NULL CHECK (expected_home_goals > 0),
  expected_away_goals numeric(10,5) NOT NULL CHECK (expected_away_goals > 0),
  home_elo_before numeric(12,4) NOT NULL,
  away_elo_before numeric(12,4) NOT NULL,
  home_matches_before integer NOT NULL CHECK (home_matches_before >= 0),
  away_matches_before integer NOT NULL CHECK (away_matches_before >= 0),
  forecasts jsonb NOT NULL CHECK (jsonb_typeof(forecasts) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sportsbook_internal_prediction_snapshot_before_kickoff
    CHECK (predicted_at < kickoff_at),
  CONSTRAINT sportsbook_internal_prediction_snapshot_team_distinct
    CHECK (home_team_id <> away_team_id),
  CONSTRAINT sportsbook_internal_prediction_snapshot_model_forecast_uq
    UNIQUE (provider_event_id, model_version, forecast_hash)
);

CREATE INDEX IF NOT EXISTS sportsbook_internal_prediction_snapshots_kickoff_idx
  ON public.sportsbook_internal_prediction_snapshots (kickoff_at, provider_event_id);
CREATE INDEX IF NOT EXISTS sportsbook_internal_prediction_snapshots_fixture_time_idx
  ON public.sportsbook_internal_prediction_snapshots (provider_event_id, model_version, predicted_at DESC);
CREATE INDEX IF NOT EXISTS sportsbook_internal_prediction_snapshots_competition_idx
  ON public.sportsbook_internal_prediction_snapshots (competition_id, kickoff_at)
  WHERE competition_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.reject_internal_prediction_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'INTERNAL_PREDICTION_SNAPSHOT_IMMUTABLE'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS sportsbook_internal_prediction_snapshot_immutable
  ON public.sportsbook_internal_prediction_snapshots;
CREATE TRIGGER sportsbook_internal_prediction_snapshot_immutable
  BEFORE UPDATE OR DELETE ON public.sportsbook_internal_prediction_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.reject_internal_prediction_snapshot_mutation();

ALTER TABLE public.sportsbook_internal_prediction_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sportsbook_internal_prediction_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.sportsbook_internal_prediction_snapshots TO service_role;
REVOKE ALL ON FUNCTION public.reject_internal_prediction_snapshot_mutation() FROM PUBLIC, anon, authenticated;
\n),
  competition_id text,
  home_team_id text NOT NULL,
  away_team_id text NOT NULL,
  kickoff_at timestamptz NOT NULL,
  predicted_at timestamptz NOT NULL DEFAULT now(),
  expected_home_goals numeric(10,5) NOT NULL CHECK (expected_home_goals > 0),
  expected_away_goals numeric(10,5) NOT NULL CHECK (expected_away_goals > 0),
  home_elo_before numeric(12,4) NOT NULL,
  away_elo_before numeric(12,4) NOT NULL,
  home_matches_before integer NOT NULL CHECK (home_matches_before >= 0),
  away_matches_before integer NOT NULL CHECK (away_matches_before >= 0),
  forecasts jsonb NOT NULL CHECK (jsonb_typeof(forecasts) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sportsbook_internal_prediction_snapshot_before_kickoff
    CHECK (predicted_at < kickoff_at),
  CONSTRAINT sportsbook_internal_prediction_snapshot_team_distinct
    CHECK (home_team_id <> away_team_id),
  CONSTRAINT sportsbook_internal_prediction_snapshot_model_fixture_uq
    UNIQUE (provider_event_id, model_version)
);

CREATE INDEX IF NOT EXISTS sportsbook_internal_prediction_snapshots_kickoff_idx
  ON public.sportsbook_internal_prediction_snapshots (kickoff_at, provider_event_id);
CREATE INDEX IF NOT EXISTS sportsbook_internal_prediction_snapshots_competition_idx
  ON public.sportsbook_internal_prediction_snapshots (competition_id, kickoff_at)
  WHERE competition_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.reject_internal_prediction_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'INTERNAL_PREDICTION_SNAPSHOT_IMMUTABLE'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS sportsbook_internal_prediction_snapshot_immutable
  ON public.sportsbook_internal_prediction_snapshots;
CREATE TRIGGER sportsbook_internal_prediction_snapshot_immutable
  BEFORE UPDATE OR DELETE ON public.sportsbook_internal_prediction_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.reject_internal_prediction_snapshot_mutation();

ALTER TABLE public.sportsbook_internal_prediction_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sportsbook_internal_prediction_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.sportsbook_internal_prediction_snapshots TO service_role;
REVOKE ALL ON FUNCTION public.reject_internal_prediction_snapshot_mutation() FROM PUBLIC, anon, authenticated;
\n