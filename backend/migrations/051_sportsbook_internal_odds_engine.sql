BEGIN;

-- GASTERUS-owned market and price layer. Sportradar event IDs remain identifiers
-- for fixture/result correlation only; no provider odds/bookmaker columns exist here.
CREATE TABLE IF NOT EXISTS sportsbook_internal_markets (
  id UUID PRIMARY KEY,
  provider_event_id TEXT NOT NULL REFERENCES sportsbook_v2_events(provider_event_id) ON DELETE RESTRICT,
  market_code TEXT NOT NULL CHECK (market_code IN ('SOCCER_1X2_3WAY','SOCCER_ASIAN_HANDICAP_2WAY','SOCCER_TOTALS_2WAY')),
  period_code TEXT NOT NULL DEFAULT 'FT' CHECK (period_code IN ('FT','HT')),
  line_value NUMERIC(10,4),
  margin_bps INTEGER NOT NULL CHECK (margin_bps BETWEEN 1 AND 2500),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(provider_event_id, market_code, period_code, line_value)
);
CREATE INDEX IF NOT EXISTS sportsbook_internal_markets_event_status_idx
  ON sportsbook_internal_markets(provider_event_id,status);

CREATE TABLE IF NOT EXISTS sportsbook_internal_selections (
  id UUID PRIMARY KEY,
  market_id UUID NOT NULL REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  selection_code TEXT NOT NULL,
  fair_probability NUMERIC(12,10) NOT NULL CHECK (fair_probability > 0 AND fair_probability < 1),
  odds_decimal NUMERIC(18,6) NOT NULL CHECK (odds_decimal > 1),
  adjusted_probability NUMERIC(12,10) NOT NULL CHECK (adjusted_probability > 0 AND adjusted_probability < 1),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(market_id,selection_code)
);
CREATE INDEX IF NOT EXISTS sportsbook_internal_selections_market_status_idx
  ON sportsbook_internal_selections(market_id,status);

CREATE TABLE IF NOT EXISTS sportsbook_internal_exposure (
  market_id UUID NOT NULL REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  selection_id UUID NOT NULL REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  stake_total BIGINT NOT NULL DEFAULT 0 CHECK (stake_total >= 0),
  gross_liability BIGINT NOT NULL DEFAULT 0 CHECK (gross_liability >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(market_id,selection_id)
);

CREATE TABLE IF NOT EXISTS sportsbook_internal_betstops (
  id UUID PRIMARY KEY,
  provider_event_id TEXT NOT NULL REFERENCES sportsbook_v2_events(provider_event_id) ON DELETE RESTRICT,
  incident_type TEXT NOT NULL CHECK (incident_type IN ('GOAL','PENALTY','RED_CARD','VAR','UNKNOWN_INCIDENT')),
  reason TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source_event_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at TIMESTAMPTZ,
  cleared_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  CHECK ((active AND cleared_at IS NULL) OR (NOT active AND cleared_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS sportsbook_internal_betstops_active_event_idx
  ON sportsbook_internal_betstops(provider_event_id,created_at DESC) WHERE active;

CREATE TABLE IF NOT EXISTS sportsbook_internal_odds_audit (
  id BIGSERIAL PRIMARY KEY,
  market_id UUID NOT NULL REFERENCES sportsbook_internal_markets(id) ON DELETE RESTRICT,
  selection_id UUID REFERENCES sportsbook_internal_selections(id) ON DELETE RESTRICT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('SYSTEM','OWNER','RISK_ENGINE')),
  actor_id UUID,
  action TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sportsbook_internal_odds_audit_market_idx
  ON sportsbook_internal_odds_audit(market_id,created_at DESC);

COMMIT;
