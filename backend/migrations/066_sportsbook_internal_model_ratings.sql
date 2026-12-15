BEGIN;

-- Internal model state is derived only from verified Soccer v4 final scores.
CREATE TABLE IF NOT EXISTS sportsbook_internal_team_ratings (
  team_id TEXT PRIMARY KEY,
  team_name TEXT NOT NULL,
  elo_rating NUMERIC(10,4) NOT NULL DEFAULT 1500,
  matches_played INTEGER NOT NULL DEFAULT 0 CHECK (matches_played >= 0),
  goals_for INTEGER NOT NULL DEFAULT 0 CHECK (goals_for >= 0),
  goals_against INTEGER NOT NULL DEFAULT 0 CHECK (goals_against >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sportsbook_internal_model_results (
  provider_event_id TEXT PRIMARY KEY REFERENCES sportsbook_v2_events(provider_event_id) ON DELETE RESTRICT,
  home_team_id TEXT NOT NULL,
  away_team_id TEXT NOT NULL,
  home_score INTEGER NOT NULL CHECK (home_score >= 0),
  away_score INTEGER NOT NULL CHECK (away_score >= 0),
  home_elo_before NUMERIC(10,4) NOT NULL,
  away_elo_before NUMERIC(10,4) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE sportsbook_internal_markets
  ADD COLUMN IF NOT EXISTS odds_origin TEXT NOT NULL DEFAULT 'OWNER'
  CHECK (odds_origin IN ('OWNER','MODEL'));

CREATE INDEX IF NOT EXISTS sportsbook_internal_model_results_processed_idx
  ON sportsbook_internal_model_results(processed_at DESC);

COMMIT;
